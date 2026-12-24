/**
 * Focus-aware keyboard navigation.
 * Shortcuts only activate when the 3D canvas has focus,
 * preventing input leakage into background Obsidian notes.
 */
export class KeyboardNav {
  private canvas: HTMLCanvasElement;
  private isFocused = false;
  private boundHandler: (e: KeyboardEvent) => void;

  // Callbacks
  private onCycleBlocked: (() => void) | null = null;
  private onCycleStale: (() => void) | null = null;
  private onResetCamera: (() => void) | null = null;
  private onEscape: (() => void) | null = null;
  private onToggleHud: (() => void) | null = null;
  private onLens: ((index: number) => void) | null = null;
  private onNext: (() => void) | null = null;
  private onSearch: (() => void) | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.canvas.tabIndex = 0; // Make canvas focusable

    // Focus ring is styled in styles.css via :focus-visible so mouse clicks
    // don't paint an outline around the entire viewport.
    this.canvas.addEventListener('focus', () => {
      this.isFocused = true;
    });

    this.canvas.addEventListener('blur', () => {
      this.isFocused = false;
    });

    this.boundHandler = (e: KeyboardEvent) => this.handleKeyPress(e);
    document.addEventListener('keydown', this.boundHandler);
  }

  setHandlers(handlers: {
    onCycleBlocked?: () => void;
    onCycleStale?: () => void;
    onResetCamera?: () => void;
    onEscape?: () => void;
    /** H: hide/show the HUD overlays (HUD-001). */
    onToggleHud?: () => void;
    /** 1-9: switch to the scan view at this zero-based position. */
    onLens?: (index: number) => void;
    /** N: visit the next agent that needs the user. */
    onNext?: () => void;
    /** Slash: move focus to search. */
    onSearch?: () => void;
  }): void {
    this.onCycleBlocked = handlers.onCycleBlocked ?? null;
    this.onCycleStale = handlers.onCycleStale ?? null;
    this.onResetCamera = handlers.onResetCamera ?? null;
    this.onEscape = handlers.onEscape ?? null;
    this.onToggleHud = handlers.onToggleHud ?? null;
    this.onLens = handlers.onLens ?? null;
    this.onNext = handlers.onNext ?? null;
    this.onSearch = handlers.onSearch ?? null;
  }

  private handleKeyPress(event: KeyboardEvent): void {
    if (document.activeElement !== this.canvas) return;
    // Leave the host's own shortcuts alone (Ctrl+S, Cmd+1 and so on).
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    if (this.onLens && /^[1-9]$/.test(event.key)) {
      event.preventDefault();
      this.onLens(Number(event.key) - 1);
      return;
    }

    switch (event.key) {
      case 'b':
        event.preventDefault();
        this.onCycleBlocked?.();
        break;
      case 's':
        event.preventDefault();
        this.onCycleStale?.();
        break;
      case ' ':
        event.preventDefault();
        this.onResetCamera?.();
        break;
      case 'h':
        if (!this.onToggleHud) return;
        event.preventDefault();
        this.onToggleHud();
        break;
      case 'n':
        if (!this.onNext) return;
        event.preventDefault();
        this.onNext();
        break;
      case '/':
        if (!this.onSearch) return;
        event.preventDefault();
        this.onSearch();
        break;
      case 'Escape':
        event.preventDefault();
        this.onEscape?.();
        break;
    }
  }

  dispose(): void {
    document.removeEventListener('keydown', this.boundHandler);
  }
}
