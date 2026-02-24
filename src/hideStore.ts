import * as vscode from 'vscode';
import { HardcodedString } from './types';

const STORAGE_KEY = 'untranslatedStringsFinder.hiddenEntries';

/**
 * Persists the set of user-hidden string entries in workspace state.
 * Key format: `<absolutePath>||<line>||<text>`
 */
export class HideStore {
  private hidden: Set<string>;

  constructor(private readonly state: vscode.Memento) {
    const stored = state.get<string[]>(STORAGE_KEY, []);
    this.hidden = new Set(stored);
  }

  /** Stable key for a HardcodedString. */
  static keyFor(h: HardcodedString): string {
    return `${h.file}||${h.line}||${h.text}`;
  }

  isHidden(h: HardcodedString): boolean {
    return this.hidden.has(HideStore.keyFor(h));
  }

  hide(h: HardcodedString): void {
    this.hidden.add(HideStore.keyFor(h));
    this.persist();
  }

  unhide(h: HardcodedString): void {
    this.hidden.delete(HideStore.keyFor(h));
    this.persist();
  }

  get size(): number {
    return this.hidden.size;
  }

  private persist(): void {
    this.state.update(STORAGE_KEY, [...this.hidden]);
  }
}
