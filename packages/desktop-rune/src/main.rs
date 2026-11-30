//! Inbox — a thin native client over the local inbox server, written in Rune.
//! `cargo run` opens the window; `-- --snap target/inbox.png` renders headless for review.

#![forbid(unsafe_code)]

mod api;

use api::{Draft, Thread, ThreadDetail};
use rune::tok::{self, radius, type_, TextStyle};
use rune::{App, AppSpec, Cx, El, GrowthSpec, Key, KeyEvent, Latest, ScrollSpec, TextEdit, Titlebar, Tx, col, el, icon, row, text, text_input};

// Completed undo operations, pushed by detached undo workers and drained in poll.
// A queue rather than a Latest lane: every `z` press must fire its own undo, and
// Latest would drop a second press while the first is in flight.
static UNDONE: std::sync::Mutex<Vec<()>> = std::sync::Mutex::new(Vec::new());

static ATTACH: rune::Icon = rune::Icon { name: "attach", view: 24.0, body: r#"<path d="M16.5 6v11.5c0 2.21-1.79 4-4 4s-4-1.79-4-4V5c0-1.38 1.12-2.5 2.5-2.5s2.5 1.12 2.5 2.5v10.5c0 .55-.45 1-1 1s-1-.45-1-1V6H10v9.5c0 1.38 1.12 2.5 2.5 2.5s2.5-1.12 2.5-2.5V5c0-2.21-1.79-4-4-4S7 2.79 7 5v12.5c0 3.04 2.46 5.5 5.5 5.5s5.5-2.46 5.5-5.5V6h-1.5z" fill="currentColor"/>"# };
static STAR: rune::Icon = rune::Icon { name: "star", view: 24.0, body: r#"<path d="M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z" fill="currentColor"/>"# };

#[derive(Clone, Copy, PartialEq)]
enum Split {
    Important,
    Other,
    Drafts,
}

enum Fetch {
    List(Split),
    Search(String),
    Detail(String),
    Act(&'static str, Vec<String>),
    DraftApprove(String),
    DraftDiscard(String),
}

enum SendResult {
    Reply(Result<(), String>, String),
    Compose(Result<(), String>, String, String, String),
}

enum Answer {
    List(Split, Result<(Vec<Thread>, std::collections::HashMap<String, u32>), String>),
    DraftList(Result<Vec<Draft>, String>),
    Search(Result<Vec<Thread>, String>),
    Detail(Result<ThreadDetail, String>),
    Acted(Result<(), String>),
}

struct State {
    split: Split,
    threads: Vec<Thread>,
    drafts: Vec<Draft>,
    cursor: usize,
    open: Option<ThreadDetail>,
    offline: bool,
    version: u64,
    time_signature: Vec<(u8, u32)>,
    latest: Latest<Answer>,
    pending_detail: Option<String>,
    replying: bool,
    reply: TextEdit,
    last_discard: Option<std::time::Instant>,
    send_lane: Latest<SendResult>,
    ask_lane: Latest<Result<String, String>>,
    sending: bool,
    searching: bool,
    loaded: bool,
    query: TextEdit,
    last_query: String,
    composing: bool,
    viewing_draft: Option<String>,
    counts: std::collections::HashMap<String, u32>,
    asking: bool,
    ask_input: TextEdit,
    ask_answer: String,
    ask_busy: bool,
    editing_draft: Option<Draft>,
    snoozing: bool,
    to: TextEdit,
    subject: TextEdit,
    body: TextEdit,
}

impl Default for State {
    fn default() -> Self {
        let mut state = State {
            split: Split::Important,
            threads: Vec::new(),
            drafts: Vec::new(),
            cursor: 0,
            open: None,
            offline: false,
            version: 0,
            time_signature: Vec::new(),
            latest: Latest::default(),
            pending_detail: None,
            replying: false,
            reply: TextEdit::new(""),
            last_discard: None,
            send_lane: Latest::default(),
            ask_lane: Latest::default(),
            sending: false,
            searching: false,
            loaded: false,
            query: TextEdit::new(""),
            last_query: String::new(),
            composing: false,
            viewing_draft: None,
            counts: std::collections::HashMap::new(),
            asking: false,
            ask_input: TextEdit::new(""),
            ask_answer: String::new(),
            ask_busy: false,
            editing_draft: None,
            snoozing: false,
            to: TextEdit::new(""),
            subject: TextEdit::new(""),
            body: TextEdit::new(""),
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
        Fetch::List(split) => Answer::List(split, match split {
            Split::Important => api::fetch_threads("important"),
            Split::Other => api::fetch_threads("other"),
            Split::Drafts => return Answer::DraftList(api::fetch_drafts()),
        }),
        Fetch::Search(q) => Answer::Search(api::search_threads(&q)),
        Fetch::Detail(id) => Answer::Detail(api::fetch_detail(&id)),
        Fetch::Act(action, ids) => Answer::Acted(api::act(action, &ids)),
        Fetch::DraftApprove(id) => Answer::Acted(api::approve_draft(&id)),
        Fetch::DraftDiscard(id) => Answer::Acted(api::discard_draft(&id)),
    }
}

/// Shape an agent draft as a list row: participants are the recipients, the
/// snippet is the body, and the reason (why the agent wrote it) rides in labels.
fn draft_row(d: &Draft) -> Thread {
    Thread {
        id: d.id.clone(),
        subject: d.subject.clone(),
        snippet: d.reason.clone().map(|r| format!("{r} · {}", d.body)).unwrap_or_else(|| d.body.clone()),
        participants: d.to.iter().chain(d.cc.iter()).cloned().collect(),
        message_count: 1,
        last_date: if d.created_at > 0.0 {
            d.created_at
        } else {
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|t| t.as_millis() as f64).unwrap_or(0.0)
        },
        unread: false,
        starred: false,
        has_attachment: false,
        important: false,
        done: false,
        trashed: false,
        sent: false,
        snoozed_until: None,
        labels: Vec::new(),
    }
}

fn refresh_list(s: &State) {
    if s.searching && !s.query.text.trim().is_empty() {
        s.latest.request(Fetch::Search(s.query.text.trim().to_string()), fetch);
        return;
    }
    s.latest.request(Fetch::List(s.split), fetch);
}

fn open_thread(s: &mut State, id: String) {
    if s.pending_detail.as_deref() != Some(id.as_str()) && s.open.as_ref().map(|d| d.id.as_str()) != Some(id.as_str()) {
        s.replying = false;
        s.reply.clear();
    }
    s.pending_detail = Some(id.clone());
    s.latest.request(Fetch::Detail(id.clone()), fetch);
    if s.threads.iter().any(|t| t.id == id && t.unread) {
        let read_id = id.clone();
        std::thread::spawn(move || { let _ = api::act_silent("read", &[read_id]); });
    }
}

fn current_id(s: &State) -> Option<String> {
    s.threads.get(s.cursor).map(|t| t.id.clone())
}

fn act(s: &mut State, action: &'static str) {
    let id = s.open.as_ref().map(|d| d.id.clone()).or_else(|| current_id(s));
    let Some(id) = id else { return };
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
            if let Some(d) = &mut s.open {
                if d.id == id { d.starred = action == "star"; }
            }
            if let Some(t) = s.threads.iter_mut().find(|t| t.id == id) {
                t.starred = action == "star";
                s.version += 1;
            }
        }
        _ => {}
    }
    std::thread::spawn(move || { let _ = api::act(action, &[id]); });
}

fn view(s: &State, cx: &mut Cx<State>) -> El {
    let dark = cx.system_dark();
    let t = tok::theme(dark);
    let inset = cx.chrome_insets().leading;
    if s.composing { compose_view(s, t, inset) } else if s.asking { ask_view(s, t, inset, dark) } else if s.viewing_draft.is_some() { draft_view(s, t, inset, dark) } else if s.snoozing { snooze_view(s, t, inset) } else if s.open.is_some() { detail_view(s, t, inset, dark) } else { list_view(s, t, inset, dark) }
}

fn field(label: &'static str, edit: &TextEdit, key: &'static str, lines: f32, t: tok::Theme) -> El {
    col().w_full().gap(4.0)
        .child(text(label).font(type_::LABEL).color(t.text_secondary))
        .child(text_input(edit, type_::BODY).key(key).label(label).w_full().min_h(20.0 * lines).color(t.text).fill(t.control_off).radius(radius::SM).padding(8.0)
            .on_edit(move |s: &mut State| match key {
                "compose-to" => &mut s.to,
                "compose-subject" => &mut s.subject,
                _ => &mut s.body,
            })
            .on_input_key(|s: &mut State, ev: &KeyEvent, tx: &mut Tx| compose_key(s, ev, tx)))
}

fn compose_key(s: &mut State, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if ev.mods.cmd && ev.key == Key::Enter {
        send_compose(s);
        return true;
    }
    if ev.key == Key::Escape {
        s.composing = false;
        return true;
    }
    if ev.key == Key::Tab {
        let order = ["compose-to", "compose-subject", "compose-body"];
        let cur = tx.focused().unwrap_or("compose-to");
        let idx = order.iter().position(|k| *k == cur).unwrap_or(0);
        let next = if ev.mods.shift { (idx + 2) % 3 } else { (idx + 1) % 3 };
        tx.focus(order[next], false);
        return true;
    }
    false
}

fn send_compose(s: &mut State) {
    let to_text = s.to.text.trim().to_string();
    let body = s.body.text.trim().to_string();
    if to_text.is_empty() || body.is_empty() { return }
    let to = to_text.split(',').map(|e| api::Address { name: String::new(), email: e.trim().to_string() })
        .filter(|a| !a.email.is_empty()).collect::<Vec<_>>();
    if to.is_empty() { return }
    let subject = s.subject.text.trim().to_string();
    if s.sending { return }
    s.sending = true;
    let (t0, s0, b0) = (
        to.iter().map(|a| a.email.clone()).collect::<Vec<_>>().join(", "),
        subject.clone(),
        body.clone(),
    );
    if let Some(draft) = s.editing_draft.clone() {
        let id = draft.id.clone();
        s.send_lane.request((), move |_| {
            let result = match api::send_edited_draft(&id, to, draft.cc.clone(), subject, body, draft.thread_id.clone(), draft.in_reply_to.clone(), draft.account_id.clone()) {
                Ok(true) => Ok(()),
                Ok(false) => Err("draft already handled elsewhere".to_string()),
                Err(e) => Err(e),
            };
            SendResult::Compose(result, t0, s0, b0)
        });
        return;
    }
    s.send_lane.request((), move |_| SendResult::Compose(api::send_reply(String::new(), to, subject, body), t0, s0, b0));
}

fn compose_view(s: &State, t: tok::Theme, inset: f32) -> El {
    col().w_full().h_full().fill(t.bg)
        .child(row().w_full().h(48.0).pl(12.0 + inset).pr(12.0).center_y().fill(t.card).window_drag()
            .child(text("New message").font(type_::TITLE).color(t.text)))
        .child(col().w_full().padding(18.0).gap(12.0)
            .child(field("To", &s.to, "compose-to", 1.0, t))
            .child(field("Subject", &s.subject, "compose-subject", 1.0, t))
            .child(field("Body", &s.body, "compose-body", 6.0, t)))
        .child(el().grow(1.0))
        .child(row().w_full().h(28.0).px(14.0).center_y()
            .child(text("Tab next field · ⌘Enter send · Esc cancel").font(type_::LABEL).color(t.text_secondary)))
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

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

fn ago(date: f64) -> String {
    let mins = (now_ms() - date) / 60_000.0;
    if mins < 60.0 { format!("{}m", mins.max(1.0) as u32) } else if mins < 1440.0 { format!("{}h", (mins / 60.0) as u32) } else { format!("{}d", (mins / 1440.0) as u32) }
}

fn ago_bucket(date: f64, now: f64) -> (u8, u32) {
    let mins = (now - date) / 60_000.0;
    if mins < 60.0 { (0, mins.max(1.0) as u32) } else if mins < 1440.0 { (1, (mins / 60.0) as u32) } else { (2, (mins / 1440.0) as u32) }
}

fn time_signature(s: &State) -> Vec<(u8, u32)> {
    let now = now_ms();
    let mut buckets: Vec<_> = s.threads.iter().map(|t| ago_bucket(t.last_date, now)).collect();
    if let Some(detail) = &s.open {
        buckets.extend(detail.messages.iter().map(|m| ago_bucket(m.date, now)));
    }
    buckets
}

fn row_el(thread: &Thread, selected: bool, idx: usize, t: tok::Theme, dark: bool) -> El {
    let id = thread.id.clone();
    let count = if thread.message_count > 1 { format!(" {}", thread.message_count) } else { String::new() };
    let dot = if thread.unread {
        text("\u{25cf}").font(type_::LABEL).color(tok::accent(0, dark)).w(14.0)
    } else {
        el().w(14.0)
    };
    let left = text(format!("{}{}", names(thread), count))
        .font(if thread.unread { TextStyle { weight: 700.0, ..type_::BODY } } else { type_::BODY })
        .color(if thread.unread { t.text } else { t.text_secondary })
        .w(160.0)
        .truncate();
    let subject = text(thread.subject.replace('\n', " "))
        .font(if thread.unread { TextStyle { weight: 700.0, ..type_::BODY } } else { type_::BODY })
        .color(t.text)
        .shrink()
        .truncate();
    let snippet = text(format!("  {}", thread.snippet.replace('\n', " ")))
        .font(type_::BODY)
        .color(t.text_secondary)
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .truncate();
    let mut flags = row().gap(8.0).center_y();
    if thread.starred {
        flags = flags.child(icon(&STAR, 12.0).color(tok::accent(0, dark)));
    }
    if thread.has_attachment {
        flags = flags.child(icon(&ATTACH, 12.0).color(t.text_secondary));
    }
    let right = text(ago(thread.last_date)).font(type_::LABEL).color(t.text_secondary);
    let bar = if selected {
        el().w(3.0).h(22.0).radius(1.5).fill(tok::accent(0, dark))
    } else {
        el().w(3.0)
    };
    row()
        .key(format!("row-{id}"))
        .w_full()
        .h(44.0)
        .px(14.0)
        .gap(10.0)
        .center_y()
        .radius(radius::SM)
        .fill(if selected { t.control_off } else { t.bg })
        .on_press(move |s: &mut State| {
            s.cursor = idx;
            if s.searching || s.split != Split::Drafts {
                s.searching = false;
                open_thread(s, id.clone());
            } else {
                s.viewing_draft = Some(id.clone());
            }
        })
        .child(bar)
        .child(dot)
        .child(left)
        .child(subject)
        .child(snippet)
        .child(flags)
        .child(right)
}

fn list_view(s: &State, t: tok::Theme, inset: f32, dark: bool) -> El {
    let tab = |label: String, split: Split| {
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
    let counts = |key: &str| match s.counts.get(key) {
        Some(n) if *n > 0 => format!(" {n}"),
        _ => String::new(),
    };
    let important_label = format!("Important{}", counts("important"));
    let other_label = format!("Other{}", counts("other"));
    let drafts_count = if s.counts.get("drafts").copied().unwrap_or(0) > 0 {
        format!(" {}", s.counts["drafts"])
    } else if s.split == Split::Drafts && s.loaded && !s.threads.is_empty() {
        format!(" {}", s.threads.len())
    } else {
        String::new()
    };
    let drafts_label = format!("Drafts{drafts_count}");
    let header = row().w_full().h(48.0).pl(12.0 + inset).pr(12.0).gap(4.0).center_y().fill(t.card).window_drag()
        .child(tab(important_label, Split::Important))
        .child(tab(other_label, Split::Other))
        .child(tab(drafts_label, Split::Drafts))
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
                row_el(thread, i == s.cursor, i, t, dark)
            },
        )
        .virtual_rows_version(s.version * 4096 + count as u64);
    let list = col()
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec::default())
        .child(rows);
    let body = if count == 0 {
        let msg = if !s.loaded && !s.offline {
            "Loading\u{2026}"
        } else if s.searching {
            "No results"
        } else if s.split == Split::Drafts {
            "No drafts awaiting approval"
        } else {
            "Inbox zero. Nice."
        };
        col().w_full().grow(1.0).center().child(text(msg).font(type_::BODY).color(t.text_secondary))
    } else {
        list
    };

    let search_bar = if s.searching {
        col().w_full().fill(t.card).px(12.0).py(6.0).child(
            text_input(&s.query, type_::BODY).key("search-box").label("Search").w_full().color(t.text)
                .on_edit(|s: &mut State| &mut s.query)
                .on_input_key(|s: &mut State, ev: &KeyEvent, tx: &mut Tx| {
                    if ev.key == Key::Escape {
                        s.searching = false;
                        s.query.clear();
                        s.threads = Vec::new();
                        refresh_list(s);
                        return true;
                    }
                    if ev.key == Key::Enter {
                        if let Some(id) = current_id(s) { s.searching = false; open_thread(s, id) }
                        return true;
                    }
                    if ev.key == Key::Tab { return true }
                    if ev.key == Key::Down {
                        if s.cursor + 1 < s.threads.len() { s.cursor += 1 }
                        if let Some(id) = current_id(s) { tx.scroll_into_view(format!("row-{id}")) }
                        return true;
                    }
                    if ev.key == Key::Up {
                        s.cursor = s.cursor.saturating_sub(1);
                        if let Some(id) = current_id(s) { tx.scroll_into_view(format!("row-{id}")) }
                        return true;
                    }
                    false
                }),
        )
    } else {
        col()
    };
    let hint_text = if s.sending {
        "Sending\u{2026}"
    } else if s.split == Split::Drafts {
        "j/k move · Enter approve & send · d discard · c compose · / search · 1 important · 2 other · q quit"
    } else {
        "j/k move · Enter open · e done · s star · z undo · c compose · / search · 1/2/3 splits · q quit"
    };
    let hint = text(hint_text)
        .font(type_::LABEL)
        .color(t.text_secondary);
    col().w_full().h_full().fill(t.bg)
        .child(header)
        .child(search_bar)
        .child(body)
        .child(row().w_full().h(28.0).px(14.0).center_y().child(hint))
}

fn detail_view(s: &State, t: tok::Theme, inset: f32, dark: bool) -> El {
    let Some(detail) = &s.open else { return el() };
    let mut messages = col().w_full().gap(14.0).padding(18.0);
    for m in &detail.messages {
        let who = if m.from.name.is_empty() { m.from.email.clone() } else { m.from.name.clone() };
        let head = row().w_full().center_y().gap(8.0)
            .child(text(who).font(TextStyle { weight: 700.0, ..type_::LABEL }).color(t.text))
            .child(text(ago(m.date)).font(type_::LABEL).color(t.text_secondary));
        let body = text(m.body.clone()).font(type_::BODY).color(t.text).w_full().wrap();
        messages = messages.child(col().w_full().gap(6.0).child(head).child(body));
    }
    let back = text("← back").font(type_::LABEL).color(tok::accent(0, dark))
        .padding(8.0)
        .on_press(|s: &mut State| { s.open = None; s.replying = false; s.reply.clear() });
    let page = col().w_full().h_full().fill(t.bg)
        .child(row().w_full().h(48.0).pl(8.0 + inset).pr(8.0).center_y().fill(t.card).window_drag().child(back))
        .child(text(detail.subject.clone()).font(type_::TITLE).color(t.text).padding(18.0))
        .child(messages.scroll(ScrollSpec::stick_bottom()).shrink().min_h(0.0).grow(1.0));
    let page = if s.replying {
        page.child(
            col().w_full().fill(t.card).padding(12.0).gap(6.0)
                .child(text_input(&s.reply, type_::BODY).key("reply-box").label("Reply").w_full().min_h(60.0).color(t.text)
                    .on_edit(|s: &mut State| &mut s.reply)
                    .on_input_key(|s: &mut State, ev: &KeyEvent, _tx: &mut Tx| {
                        if ev.mods.cmd && ev.key == Key::Enter {
                            send_reply(s);
                            return true;
                        }
                        if ev.key == Key::Escape {
                            s.replying = false;
                            s.reply.clear();
                            return true;
                        }
                        false
                    }))
                .child(text("⌘Enter send · Esc cancel").font(type_::LABEL).color(t.text_secondary)),
        )
    } else {
        page.child(row().w_full().h(28.0).px(14.0).center_y()
            .child(text("Esc back · r reply · e done · s star").font(type_::LABEL).color(t.text_secondary)))
    };
    page
}

fn send_reply(s: &mut State) {
    let Some(detail) = &s.open else { return };
    let body = s.reply.text.trim().to_string();
    if body.is_empty() { return }
    // Reply to the most recent sender who isn't us; if we wrote last, walk back
    // to the last incoming sender so follow-ups reach the other party.
    let self_email = api::self_email();
    let target = detail.messages.iter().rev()
        .find(|m| !m.from.email.eq_ignore_ascii_case(&self_email))
        .or(detail.messages.last());
    let Some(target) = target else { return };
    let to = vec![api::Address { name: target.from.name.clone(), email: target.from.email.clone() }];
    let subject = if detail.subject.starts_with("Re:") { detail.subject.clone() } else { format!("Re: {}", detail.subject) };
    let thread_id = detail.id.clone();
    if s.sending { return }
    s.sending = true;
    let body_copy = body.clone();
    s.send_lane.request((), move |_| SendResult::Reply(api::send_reply(thread_id, to, subject, body), body_copy));
    // Composer stays open with its text until the lane confirms the send.
}


fn submit_ask(s: &mut State) {
    let prompt = s.ask_input.text.trim().to_string();
    if prompt.is_empty() || s.ask_busy { return }
    s.ask_busy = true;
    s.ask_answer = String::new();
    let thread_id = s.open.as_ref().map(|d| d.id.clone());
    s.ask_lane.request((), move |_| api::ask(&prompt, thread_id.as_deref()));
}

fn ask_key(s: &mut State, ev: &KeyEvent, _tx: &mut Tx) -> bool {
    if ev.key == Key::Enter {
        submit_ask(s);
        return true;
    }
    if ev.key == Key::Escape {
        s.asking = false;
        return true;
    }
    false
}

fn ask_view(s: &State, t: tok::Theme, inset: f32, dark: bool) -> El {
    let thread_note = if s.open.is_some() { " — about the open thread" } else { "" };
    let mut body = col().w_full().padding(18.0).gap(14.0).scroll(ScrollSpec::default()).shrink().min_h(0.0).grow(1.0)
        .child(text_input(&s.ask_input, type_::BODY).key("ask-input").label("Ask anything about your mail").w_full().color(t.text).fill(t.control_off).radius(radius::SM).padding(8.0)
            .on_edit(|s: &mut State| &mut s.ask_input)
            .on_input_key(|s: &mut State, ev: &KeyEvent, tx: &mut Tx| ask_key(s, ev, tx)));
    if s.ask_busy {
        body = body.child(text("Thinking\u{2026}").font(type_::BODY).color(t.text_secondary));
    } else if !s.ask_answer.is_empty() {
        body = body.child(text(s.ask_answer.clone()).font(type_::BODY).color(t.text).w_full().wrap());
    } else {
        body = body.child(text("Answers use your mailbox as context. Try: what needs a reply first?").font(type_::LABEL).color(t.text_secondary).w_full().wrap());
    }
    col().w_full().h_full().fill(t.bg)
        .child(row().w_full().h(48.0).pl(12.0 + inset).pr(12.0).center_y().fill(t.card).window_drag()
            .child(text("Ask AI").font(type_::TITLE).color(t.text))
            .child(text(thread_note).font(type_::LABEL).color(tok::accent(0, dark))))
        .child(body)
        .child(row().w_full().h(28.0).px(14.0).center_y()
            .child(text("Enter ask · Esc close").font(type_::LABEL).color(t.text_secondary)))
}

fn approve_viewed_draft(s: &mut State) {
    let Some(id) = s.viewing_draft.take() else { return };
    if let Some(pos) = s.threads.iter().position(|t| t.id == id) {
        s.threads.remove(pos);
        s.cursor = s.cursor.min(s.threads.len().saturating_sub(1));
        s.version += 1;
    }
    s.latest.request(Fetch::DraftApprove(id), fetch);
}

fn discard_viewed_draft(s: &mut State) {
    let Some(id) = s.viewing_draft.take() else { return };
    if let Some(pos) = s.threads.iter().position(|t| t.id == id) {
        s.threads.remove(pos);
        s.cursor = s.cursor.min(s.threads.len().saturating_sub(1));
        s.version += 1;
    }
    s.latest.request(Fetch::DraftDiscard(id), fetch);
}

fn edit_viewed_draft(s: &mut State, tx: &mut Tx) {
    let Some(id) = s.viewing_draft.take() else { return };
    let Some(draft) = s.drafts.iter().find(|d| d.id == id).cloned() else { return };
    // A dirty composer holds an unsent new message: stash it as a user draft
    // before reusing the buffer, unless it's this same draft's edit session.
    let dirty = !s.to.text.trim().is_empty() || !s.subject.text.trim().is_empty() || !s.body.text.trim().is_empty();
    let matches = |d: &Draft| {
        s.to.text.trim() == d.to.iter().map(|a| a.email.clone()).collect::<Vec<_>>().join(", ")
            && s.subject.text.trim() == d.subject.trim()
            && s.body.text.trim() == d.body.trim()
    };
    // No stash when the buffer holds this same edit session, or the unchanged
    // content of the draft being edited — that content still exists as its
    // pending draft, so overwriting it loses nothing and stashing would duplicate it.
    let represented = s.editing_draft.as_ref().is_some_and(|d| matches(d));
    let same_edit = s.editing_draft.as_ref().is_some_and(|d| d.id == id) || matches(&draft) || represented;
    if dirty && !same_edit {
        let to = s.to.text.split(',').map(|e| api::Address { name: String::new(), email: e.trim().to_string() })
            .filter(|a| !a.email.is_empty()).collect::<Vec<_>>();
        let subject = s.subject.text.trim().to_string();
        let body = s.body.text.trim().to_string();
        std::thread::spawn(move || { let _ = api::save_draft(to, subject, body); });
    }
    s.to = TextEdit::new(&draft.to.iter().map(|a| a.email.clone()).collect::<Vec<_>>().join(", "));
    s.subject = TextEdit::new(&draft.subject);
    s.body = TextEdit::new(&draft.body);
    s.editing_draft = Some(draft);
    s.composing = true;
    tx.focus("compose-body", false);
}

fn move_draft_cursor(s: &mut State, delta: isize, tx: &mut Tx) {
    if s.threads.is_empty() { return }
    let next = (s.cursor as isize + delta).clamp(0, s.threads.len() as isize - 1) as usize;
    s.cursor = next;
    if let Some(id) = current_id(s) {
        s.viewing_draft = Some(id.clone());
        tx.scroll_into_view(format!("row-{id}"));
    }
}

fn snooze_options() -> [(f64, &'static str); 4] {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
    [
        (now + 3.0 * 3_600_000.0, "Later today"),
        (morning(1.0), "Tomorrow morning"),
        (morning(3.0), "In 3 days"),
        (morning(7.0), "In 7 days"),
    ]
}

fn morning(days: f64) -> f64 {
    // Rough local-time-free approximation: now + days, snapped to 8am UTC.
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0);
    let day = 86_400_000.0;
    let target = now + days * day;
    (target / day).floor() * day + 8.0 * 3_600_000.0
}

fn pick_snooze(s: &mut State, idx: usize) {
    let (until, _) = snooze_options()[idx - 1];
    s.snoozing = false;
    let id = s.open.as_ref().map(|d| d.id.clone()).or_else(|| current_id(s));
    let Some(id) = id else { return };
    if let Some(pos) = s.threads.iter().position(|t| t.id == id) {
        s.threads.remove(pos);
        s.cursor = s.cursor.min(s.threads.len().saturating_sub(1));
        s.version += 1;
    }
    s.open = None;
    std::thread::spawn(move || { let _ = api::snooze(&[id], until); });
}

fn snooze_view(s: &State, t: tok::Theme, inset: f32) -> El {
    let _ = inset;
    let mut options = col().w_full().gap(4.0).padding(14.0);
    for (i, (_, label)) in snooze_options().iter().enumerate() {
        let idx = i + 1;
        options = options.child(
            row().w_full().padding(10.0).radius(radius::SM).fill(t.card)
                .on_press(move |s: &mut State| pick_snooze(s, idx))
                .child(text(*label).font(type_::BODY).color(t.text).grow(1.0))
                .child(text(format!("{idx}")).font(type_::LABEL).color(t.text_secondary)),
        );
    }
    col().w_full().h_full().fill(t.bg)
        .child(row().w_full().h(48.0).pl(12.0 + inset).pr(12.0).center_y().fill(t.card).window_drag()
            .child(text("Remind me").font(type_::TITLE).color(t.text)))
        .child(options)
        .child(el().grow(1.0))
        .child(row().w_full().h(28.0).px(14.0).center_y()
            .child(text("1-4 pick · Esc cancel").font(type_::LABEL).color(t.text_secondary)))
}

fn draft_view(s: &State, t: tok::Theme, inset: f32, dark: bool) -> El {
    let Some(id) = &s.viewing_draft else { return el() };
    let Some(draft) = s.drafts.iter().find(|d| &d.id == id) else { return el() };
    let back = text("\u{2190} back").font(type_::LABEL).color(tok::accent(0, dark))
        .padding(8.0)
        .on_press(|s: &mut State| { s.viewing_draft = None });
    let to_line = format!("To: {}", draft.to.iter().map(|a| a.email.clone()).collect::<Vec<_>>().join(", "));
    let cc_line = if draft.cc.is_empty() { String::new() } else { format!("Cc: {}", draft.cc.iter().map(|a| a.email.clone()).collect::<Vec<_>>().join(", ")) };
    let mut meta = col().w_full().gap(4.0)
        .child(text(to_line).font(type_::LABEL).color(t.text_secondary));
    if !cc_line.is_empty() {
        meta = meta.child(text(cc_line).font(type_::LABEL).color(t.text_secondary));
    }
    if let Some(reason) = &draft.reason {
        meta = meta.child(text(format!("agent: {reason}")).font(type_::LABEL).color(tok::accent(0, dark)));
    }
    let body = text(draft.body.clone()).font(type_::BODY).color(t.text).w_full().wrap();
    col().w_full().h_full().fill(t.bg)
        .child(row().w_full().h(48.0).pl(8.0 + inset).pr(8.0).center_y().fill(t.card).window_drag()
            .child(back)
            .child(text("  Draft — review before sending").font(type_::LABEL).color(t.text_secondary)))
        .child(col().w_full().padding(18.0).gap(12.0).scroll(ScrollSpec::default()).shrink().min_h(0.0).grow(1.0)
            .child(text(draft.subject.clone()).font(type_::TITLE).color(t.text))
            .child(meta)
            .child(body))
        .child(row().w_full().h(28.0).px(14.0).center_y()
            .child(text("\u{2318}Enter approve & send · e edit · d discard · j/k next/prev · Esc back").font(type_::LABEL).color(t.text_secondary)))
}

fn on_key(s: &mut State, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if s.composing {
        if ev.key == Key::Escape {
            s.composing = false;
            return true;
        }
        return false;
    }
    if s.searching && s.open.is_none() {
        return false;
    }
    if s.replying {
        let cmd_enter = ev.mods.cmd && ev.key == Key::Enter;
        if cmd_enter {
            send_reply(s);
            return true;
        }
        if ev.key == Key::Escape {
            s.replying = false;
            s.reply.clear();
            return true;
        }
        // Everything else belongs to the focused text input.
        return false;
    }
    if s.viewing_draft.is_some() {
        if ev.mods.cmd && ev.key == Key::Enter {
            approve_viewed_draft(s);
            return true;
        }
        if let Key::Text(ch) = &ev.key {
            match ch.as_str() {
                "d" => { discard_viewed_draft(s); return true }
                "e" => { edit_viewed_draft(s, tx); return true }
                "j" => { move_draft_cursor(s, 1, tx); return true }
                "k" => { move_draft_cursor(s, -1, tx); return true }
                _ => {}
            }
        }
    }
    if s.snoozing {
        if ev.key == Key::Escape {
            s.snoozing = false;
            return true;
        }
        if let Key::Text(ch) = &ev.key {
            if let Some(idx) = ch.parse::<usize>().ok().filter(|i| (1..=4).contains(i)) {
                pick_snooze(s, idx);
                return true;
            }
        }
        return true;
    }
    match &ev.key {
        Key::Escape => {
            if s.asking {
                s.asking = false;
                return true;
            }
            if s.viewing_draft.is_some() {
                s.viewing_draft = None;
                return true;
            }
            if s.snoozing {
                s.snoozing = false;
                return true;
            }
            if s.open.is_some() {
                s.open = None;
                s.replying = false;
                s.reply.clear();
            }
        }
        Key::Enter => {
            if s.open.is_none() {
                if s.split == Split::Drafts {
                    if let Some(id) = current_id(s) { s.viewing_draft = Some(id) }
                } else if let Some(id) = current_id(s) { open_thread(s, id) }
            }
        }
        Key::Text(ch) if ch == "j" || (ch == "n" && s.open.is_none()) => {
            if s.cursor + 1 < s.threads.len() { s.cursor += 1 }
            if let Some(id) = current_id(s) { tx.scroll_into_view(format!("row-{id}")) }
        }
        Key::Text(ch) if ch == "k" || (ch == "p" && s.open.is_none()) => {
            s.cursor = s.cursor.saturating_sub(1);
            if let Some(id) = current_id(s) { tx.scroll_into_view(format!("row-{id}")) }
        }
        Key::Text(ch) if ch == "/" && s.open.is_none() => {
            s.searching = true;
            tx.focus("search-box", false);
        }
        Key::Text(ch) if ch == "c" => {
            s.composing = true;
            tx.focus("compose-to", false);
        }
        Key::Text(ch) if ch == "r" && s.open.is_some() => {
            s.replying = true;
            tx.focus("reply-box", false);
        }
        Key::Text(ch) if ch == "e" => {
            act(s, "done");
            s.open = None;
        }
        Key::Text(ch) if ch == "d" && s.split == Split::Drafts && s.open.is_none() => {
            let cooled = s.last_discard.map(|t| t.elapsed().as_millis() > 400).unwrap_or(true);
            if !cooled { return true }
            if let Some(id) = current_id(s) {
                s.last_discard = Some(std::time::Instant::now());
                if let Some(pos) = s.threads.iter().position(|t| t.id == id) {
                    s.threads.remove(pos);
                    s.cursor = s.cursor.min(s.threads.len().saturating_sub(1));
                    s.version += 1;
                }
                s.latest.request(Fetch::DraftDiscard(id), fetch);
            }
        }
        Key::Text(ch) if ch == "3" => {
            s.open = None;
            s.split = Split::Drafts;
            s.cursor = 0;
            s.threads = Vec::new();
            refresh_list(s);
        }
        Key::Text(ch) if ch == "s" => {
            let starred = if let Some(d) = &s.open {
                d.starred
            } else {
                s.threads.get(s.cursor).map(|t| t.starred).unwrap_or(false)
            };
            act(s, if starred { "unstar" } else { "star" });
        }
        Key::Command(cmd) if *cmd == 'j' => {
            s.asking = true;
            s.ask_answer = String::new();
            tx.focus("ask-input", false);
        }
        Key::Text(ch) if ch == "h" && s.split != Split::Drafts => {
            s.snoozing = true;
        }
        Key::Text(ch) if ch == "z" => {
            std::thread::spawn(|| {
                if api::undo().is_ok() {
                    if let Ok(mut done) = UNDONE.lock() { done.push(()); }
                }
            });
        }
        Key::Text(ch) if ch == "1" => {
            s.open = None;
            s.split = Split::Important;
            s.cursor = 0;
            s.threads = Vec::new();
            s.version += 1;
            refresh_list(s);
        }
        Key::Text(ch) if ch == "2" => {
            s.open = None;
            s.split = Split::Other;
            s.cursor = 0;
            s.threads = Vec::new();
            s.version += 1;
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
    spec.setup = Some(|s: &mut State, waker| {
        s.latest.set_waker(waker.clone());
        s.send_lane.set_waker(waker);
    });
    spec.poll = Some(|s: &mut State, _, _tx: &mut Tx| {
        let mut changed = false;
        if let Some(answer) = s.latest.take() {
            match answer {
                Answer::List(split, Ok((threads, counts))) => {
                    if s.offline {
                        s.offline = false;
                        changed = true;
                    }
                    if !s.loaded {
                        s.loaded = true;
                        changed = true;
                    }
                    if s.counts != counts {
                        s.counts = counts;
                        changed = true;
                    }
                    if split == s.split {
                        let cursor = s.cursor.min(threads.len().saturating_sub(1));
                        let rows_changed = s.threads != threads;
                        let cursor_changed = s.cursor != cursor;
                        if rows_changed || cursor_changed {
                            s.threads = threads;
                            s.cursor = cursor;
                            s.version += 1;
                            changed = true;
                        }
                    }
                }
                Answer::DraftList(Ok(drafts)) => {
                    if s.offline {
                        s.offline = false;
                        changed = true;
                    }
                    if s.split == Split::Drafts {
                        // Compare against freshly derived rows, not lengths: search results
                        // can occupy s.threads with a coincidentally equal count, and a
                        // length-only check would keep showing them as phantom drafts.
                        let rows: Vec<Thread> = drafts.iter().map(draft_row).collect();
                        let rows_changed = s.threads != rows;
                        let cursor = s.cursor.min(drafts.len().saturating_sub(1));
                        let cursor_changed = s.cursor != cursor;
                        let loaded_changed = !s.loaded;
                        if rows_changed {
                            s.drafts = drafts;
                            s.threads = rows;
                        }
                        if cursor_changed {
                            s.cursor = cursor;
                        }
                        if loaded_changed {
                            s.loaded = true;
                        }
                        if rows_changed || cursor_changed {
                            s.version += 1;
                        }
                        changed |= rows_changed || cursor_changed || loaded_changed;
                    }
                }
                Answer::DraftList(Err(_)) | Answer::Search(Err(_)) | Answer::List(_, Err(_)) => {
                    if !s.offline {
                        s.offline = true;
                        changed = true;
                    }
                }
                Answer::Search(Ok(threads)) => {
                    if s.offline {
                        s.offline = false;
                        changed = true;
                    }
                    if s.searching {
                        let cursor = s.cursor.min(threads.len().saturating_sub(1));
                        let rows_changed = s.threads != threads;
                        let cursor_changed = s.cursor != cursor;
                        if rows_changed || cursor_changed {
                            s.threads = threads;
                            s.cursor = cursor;
                            s.version += 1;
                            changed = true;
                        }
                    }
                }
                Answer::Detail(Ok(detail)) => {
                    if s.pending_detail.as_deref() == Some(detail.id.as_str()) {
                        s.open = Some(detail);
                        s.pending_detail = None;
                        changed = true;
                    }
                }
                Answer::Detail(Err(_)) => {
                    s.pending_detail = None;
                }
                Answer::Acted(_) => {}
            }
            // Continuous sync: fire the next list poll after every answer.
            refresh_list(s);
        }
        if s.searching && s.query.text.trim() != s.last_query {
            s.last_query = s.query.text.trim().to_string();
            if !s.last_query.is_empty() {
                s.latest.request(Fetch::Search(s.last_query.clone()), fetch);
            }
        }
        let undos = UNDONE.lock().map(|mut d| std::mem::take(&mut *d)).unwrap_or_default();
        if !undos.is_empty() {
            // The undo reverted server state the detail view caches (star, read):
            // refetch the open conversation so its flags match again.
            if let Some(d) = &s.open {
                let id = d.id.clone();
                s.pending_detail = Some(id.clone());
                s.latest.request(Fetch::Detail(id), fetch);
            }
        }
        if let Some(result) = s.ask_lane.take() {
            s.ask_busy = false;
            match result {
                Ok(answer) => s.ask_answer = answer,
                Err(err) => s.ask_answer = format!("Ask failed: {err}"),
            }
            s.version += 1;
            changed = true;
        }
        if let Some(result) = s.send_lane.take() {
            match result {
                SendResult::Reply(Ok(()), sent) => {
                    s.sending = false;
                    if s.reply.text.trim() == sent {
                        s.reply.clear();
                        s.replying = false;
                    } else {
                        // They kept typing after the snapshot went out: keep the newer words.
                        s.replying = true;
                    }
                }
                SendResult::Reply(Err(_), _) => {
                    s.sending = false;
                    s.offline = true;
                }
                SendResult::Compose(Ok(()), _, s0, b0) => {
                    s.sending = false;
                    if s.subject.text.trim() == s0 && s.body.text.trim() == b0 {
                        s.editing_draft = None;
                        s.to.clear();
                        s.subject.clear();
                        s.body.clear();
                        s.composing = false;
                    }
                }
                SendResult::Compose(Err(err), _, _, _) => {
                    s.sending = false;
                    if err.contains("already handled") {
                        // The draft is gone server-side: the buffer is now a plain
                        // new message, and retrying must not target the dead draft.
                        s.editing_draft = None;
                    }
                    s.offline = true;
                }
            }
            changed = true;
        }
        let signature = time_signature(s);
        if s.time_signature != signature {
            s.time_signature = signature;
            changed = true;
        }
        changed
    });
    let app = App::new(spec).titlebar(Titlebar::new(48.0));
    let handle = app.handle();
    app.on_ready(move |_| handle.update(|s, _tx| refresh_list(s))).run();
}
