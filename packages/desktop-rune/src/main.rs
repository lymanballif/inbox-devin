//! Inbox — a thin native client over the local inbox server, written in Rune.
//! `cargo run` opens the window; `-- --snap target/inbox.png` renders headless for review.

#![forbid(unsafe_code)]

mod api;

use api::{Thread, ThreadDetail};
use rune::tok::{self, radius, type_, TextStyle};
use rune::{App, AppSpec, Cx, El, GrowthSpec, Key, KeyEvent, Latest, ScrollSpec, Tx, col, el, row, text};

#[derive(Clone, Copy, PartialEq)]
enum Split {
    Important,
    Other,
}

enum Fetch {
    List(Split),
    Detail(String),
    Act(&'static str, Vec<String>),
}

enum Answer {
    List(Split, Result<Vec<Thread>, String>),
    Detail(Result<ThreadDetail, String>),
    Acted(Result<(), String>),
}

struct State {
    split: Split,
    threads: Vec<Thread>,
    cursor: usize,
    open: Option<ThreadDetail>,
    offline: bool,
    version: u64,
    latest: Latest<Answer>,
    pending_detail: Option<String>,
}

impl Default for State {
    fn default() -> Self {
        let mut state = State {
            split: Split::Important,
            threads: Vec::new(),
            cursor: 0,
            open: None,
            offline: false,
            version: 0,
            latest: Latest::default(),
            pending_detail: None,
        };
        state.latest.request(Fetch::List(Split::Important), fetch);
        state
    }
}

fn fetch(what: Fetch) -> Answer {
    // Continuous polling: the worker waits a beat before the fetch so a new
    // request fired after each answer keeps the mailbox live without a busy loop.
    std::thread::sleep(std::time::Duration::from_millis(500));
    match what {
        Fetch::List(split) => Answer::List(split, api::fetch_threads(match split {
            Split::Important => "important",
            Split::Other => "other",
        })),
        Fetch::Detail(id) => Answer::Detail(api::fetch_detail(&id)),
        Fetch::Act(action, ids) => Answer::Acted(api::act(action, &ids)),
    }
}

fn refresh_list(s: &State) {
    s.latest.request(Fetch::List(s.split), fetch);
}

fn open_thread(s: &mut State, id: String) {
    s.pending_detail = Some(id.clone());
    s.latest.request(Fetch::Detail(id), fetch);
}

fn current_id(s: &State) -> Option<String> {
    s.threads.get(s.cursor).map(|t| t.id.clone())
}

fn act(s: &mut State, action: &'static str) {
    let Some(id) = current_id(s) else { return };
    // Optimistic: apply the visible effect now; the next poll corrects if the server disagrees.
    match action {
        "done" => {
            if let Some(pos) = s.threads.iter().position(|t| t.id == id) {
                s.threads.remove(pos);
                s.cursor = s.cursor.min(s.threads.len().saturating_sub(1));
                s.version += 1;
            }
        }
        "star" | "unstar" => {
            if let Some(t) = s.threads.iter_mut().find(|t| t.id == id) {
                t.starred = action == "star";
                s.version += 1;
            }
        }
        _ => {}
    }
    s.latest.request(Fetch::Act(action, vec![id]), fetch);
}

fn view(s: &State, cx: &mut Cx<State>) -> El {
    let t = tok::theme(cx.system_dark());
    if s.open.is_some() { detail_view(s, t) } else { list_view(s, t) }
}

fn names(t: &Thread) -> String {
    let mut names: Vec<String> = t
        .participants
        .iter()
        .map(|p| if p.name.is_empty() { p.email.clone() } else { p.name.clone() })
        .collect();
    names.dedup();
    if names.len() > 2 { format!("{}, …", names[0]) } else { names.join(", ") }
}

fn ago(date: f64) -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
    let mins = (now - date) / 60_000.0;
    if mins < 60.0 { format!("{}m", mins.max(1.0) as u32) } else if mins < 1440.0 { format!("{}h", (mins / 60.0) as u32) } else { format!("{}d", (mins / 1440.0) as u32) }
}

fn row_el(thread: &Thread, selected: bool, t: tok::Theme) -> El {
    let id = thread.id.clone();
    let star = if thread.starred { "★ " } else { "" };
    let unread_dot = if thread.unread { "● " } else { "" };
    let attach = if thread.has_attachment { " 📎" } else { "" };
    let count = if thread.message_count > 1 { format!(" {}", thread.message_count) } else { String::new() };
    let left = text(format!("{unread_dot}{}{count}", names(thread)))
        .font(type_::BODY)
        .color(if thread.unread { t.text } else { t.text_secondary })
        .w(190.0)
        .truncate();
    let middle = text(format!("{} — {star}{}{attach}", thread.subject, thread.snippet))
        .font(if thread.unread { TextStyle { weight: 700.0, ..type_::BODY } } else { type_::BODY })
        .color(if thread.unread { t.text } else { t.text_secondary })
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .truncate();
    let right = text(ago(thread.last_date)).font(type_::LABEL).color(t.text_secondary);
    row()
        .key(format!("row-{id}"))
        .w_full()
        .h(44.0)
        .px(14.0)
        .gap(10.0)
        .center_y()
        .radius(radius::SM)
        .fill(if selected { t.control_off } else { t.bg })
        .on_press(move |s: &mut State| open_thread(s, id.clone()))
        .child(left)
        .child(middle)
        .child(right)
}

fn list_view(s: &State, t: tok::Theme) -> El {
    let tab = |label: &'static str, split: Split| {
        let active = s.split == split;
        text(label)
            .font(if active { TextStyle { weight: 700.0, ..type_::LABEL } } else { type_::LABEL })
            .color(if active { t.text } else { t.text_secondary })
            .padding(8.0)
            .on_press(move |s: &mut State| {
                if s.split != split {
                    s.split = split;
                    s.cursor = 0;
                    s.threads = Vec::new();
                    refresh_list(s);
                }
            })
    };
    let header = row().w_full().h(48.0).px(12.0).gap(4.0).center_y().fill(t.card)
        .child(tab("Important", Split::Important))
        .child(tab("Other", Split::Other))
        .child(el().grow(1.0))
        .child(text(if s.offline { "offline" } else { "" }).font(type_::LABEL).color(t.text_secondary));

    let count = s.threads.len();
    let rows = col()
        .key("thread-list")
        .w_full()
        .growth(GrowthSpec::default())
        .virtual_rows(
            count,
            44.0,
            |s: &State, i| std::borrow::Cow::Owned(s.threads.get(i).map(|t| t.id.clone()).unwrap_or_default()),
            move |s: &State, i| {
                let Some(thread) = s.threads.get(i) else { return el() };
                row_el(thread, i == s.cursor, t)
            },
        )
        .virtual_rows_version(s.version * 4096 + count as u64);
    let list = col()
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec::stick_bottom())
        .child(rows);

    let hint = text("j/k move · Enter open · e done · s star · 1 important · 2 other · q quit")
        .font(type_::LABEL)
        .color(t.text_secondary);
    col().w_full().h_full().fill(t.bg)
        .child(header)
        .child(list)
        .child(row().w_full().h(28.0).px(14.0).center_y().child(hint))
}

fn detail_view(s: &State, t: tok::Theme) -> El {
    let Some(detail) = &s.open else { return el() };
    let mut messages = col().w_full().gap(14.0).padding(18.0);
    for m in &detail.messages {
        let who = if m.from.name.is_empty() { m.from.email.clone() } else { m.from.name.clone() };
        let head = row().w_full().center_y().gap(8.0)
            .child(text(who).font(TextStyle { weight: 700.0, ..type_::LABEL }).color(t.text))
            .child(text(ago(m.date)).font(type_::LABEL).color(t.text_secondary));
        let body = text(m.body.clone()).font(type_::BODY).color(t.text).w_full();
        messages = messages.child(col().w_full().gap(6.0).child(head).child(body));
    }
    let back = text("← back").font(type_::LABEL).color(tok::accent(0, true))
        .padding(8.0)
        .on_press(|s: &mut State| s.open = None);
    col().w_full().h_full().fill(t.bg)
        .child(row().w_full().h(48.0).px(8.0).center_y().fill(t.card).child(back))
        .child(text(detail.subject.clone()).font(type_::TITLE).color(t.text).padding(18.0))
        .child(messages.scroll(ScrollSpec::stick_bottom()).shrink().min_h(0.0).grow(1.0))
        .child(row().w_full().h(28.0).px(14.0).center_y()
            .child(text("Esc back · e done · s star").font(type_::LABEL).color(t.text_secondary)))
}

fn on_key(s: &mut State, ev: &KeyEvent, tx: &mut Tx) -> bool {
    // Text inputs take their own keys; when compose lands this guard keeps typing safe.
    match &ev.key {
        Key::Escape => {
            if s.open.is_some() {
                s.open = None;
            }
        }
        Key::Enter => {
            if s.open.is_none() {
                if let Some(id) = current_id(s) { open_thread(s, id) }
            }
        }
        Key::Text(ch) if ch == "j" || (ch == "n" && s.open.is_none()) => {
            if s.cursor + 1 < s.threads.len() { s.cursor += 1 }
        }
        Key::Text(ch) if ch == "k" || (ch == "p" && s.open.is_none()) => {
            s.cursor = s.cursor.saturating_sub(1);
        }
        Key::Text(ch) if ch == "e" => {
            act(s, "done");
            s.open = None;
        }
        Key::Text(ch) if ch == "s" => {
            let starred = s.threads.get(s.cursor).map(|t| t.starred).unwrap_or(false);
            act(s, if starred { "unstar" } else { "star" });
        }
        Key::Text(ch) if ch == "1" => {
            s.split = Split::Important;
            s.cursor = 0;
            refresh_list(s);
        }
        Key::Text(ch) if ch == "2" => {
            s.split = Split::Other;
            s.cursor = 0;
            refresh_list(s);
        }
        Key::Command('q') => tx.quit(),
        _ => return false,
    }
    true
}

fn main() {
    let mut spec = AppSpec::new("Inbox", (880.0, 620.0), State::default, view);
    spec.on_key = Some(on_key);
    spec.setup = Some(|s: &mut State, waker| s.latest.set_waker(waker));
    spec.poll = Some(|s: &mut State, _, _tx: &mut Tx| {
        let mut changed = false;
        if let Some(answer) = s.latest.take() {
                    match answer {
                Answer::List(split, Ok(threads)) => {
                    if split == s.split {
                        s.threads = threads;
                        s.cursor = s.cursor.min(s.threads.len().saturating_sub(1));
                        s.offline = false;
                        s.version += 1;
                    }
                }
                Answer::List(_, Err(_)) => s.offline = true,
                Answer::Detail(Ok(detail)) => {
                    if s.pending_detail.as_deref() == Some(detail.id.as_str()) {
                        s.open = Some(detail);
                        s.pending_detail = None;
                    }
                }
                Answer::Detail(Err(_)) => s.pending_detail = None,
                Answer::Acted(_) => {}
            }
            // Continuous sync: fire the next list poll after every answer.
            refresh_list(s);
            changed = true;
        }
        changed
    });
    let app = App::new(spec);
    let handle = app.handle();
    app.on_ready(move |_| handle.update(|s, _tx| refresh_list(s))).run();
}
