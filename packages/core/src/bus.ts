import type { Event } from "@inbox/schema"

export class Bus {
  private listeners = new Set<(event: Event) => void>()

  subscribe(listener: (event: Event) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  publish(event: Event) {
    this.listeners.forEach((listener) => listener(event))
  }
}
