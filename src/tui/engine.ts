export interface TuiCell {
  char: string;
  fg: string;
  bg: string;
}

export class TuiEngine {
  width: number = 80;
  height: number = 24;
  private buffer: TuiCell[][] = [];
  private keyCallbacks: ((key: string) => void)[] = [];
  private resizeCallbacks: (() => void)[] = [];

  // Color Constants (Truecolor RGB format)
  static FG_PRIMARY = "\x1b[38;2;243;244;246m";   // White-ish
  static FG_SECONDARY = "\x1b[38;2;156;163;175m"; // Gray
  static FG_MUTED = "\x1b[38;2;100;116;139m";     // Slate Gray
  static FG_HIGHLIGHT = "\x1b[38;2;59;130;246m";   // Blue
  static FG_SUCCESS = "\x1b[38;2;16;185;129m";    // Green
  static FG_WARNING = "\x1b[38;2;245;158;11m";    // Amber
  static FG_ERROR = "\x1b[38;2;239;68;68m";       // Red

  static BG_DEFAULT = "\x1b[48;2;15;23;42m";       // Dark Slate (Background)
  static BG_PANEL = "\x1b[48;2;30;41;59m";         // Lighter Slate
  static BG_SELECTED = "\x1b[48;2;37;99;235m";     // Blue Selection
  static BG_SUCCESS = "\x1b[48;2;6;78;59m";        // Dark Green
  static BG_ERROR = "\x1b[48;2;127;29;29m";        // Dark Red
  
  static RESET = "\x1b[0m";
  static BOLD = "\x1b[1m";

  constructor() {
    this.updateSize();
    this.initBuffer();
  }

  private updateSize() {
    this.width = process.stdout.columns || 80;
    this.height = process.stdout.rows || 24;
  }

  private initBuffer() {
    this.buffer = [];
    for (let y = 0; y < this.height; y++) {
      const row: TuiCell[] = [];
      for (let x = 0; x < this.width; x++) {
        row.push({ char: " ", fg: TuiEngine.FG_PRIMARY, bg: TuiEngine.BG_DEFAULT });
      }
      this.buffer.push(row);
    }
  }

  /**
   * Start the TUI engine (enter raw mode, alternate screen buffer, clear screen, hide cursor).
   */
  start() {
    // Alternate screen buffer
    process.stdout.write("\x1b[?1049h");
    // Hide cursor
    process.stdout.write("\x1b[?25l");
    
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");

    process.stdin.on("data", this.handleInput);
    process.stdout.on("resize", this.handleResize);

    // Initial draw
    this.clear();
    this.render();

    // Clean exit handlers
    process.on("SIGINT", this.cleanupAndExit);
    process.on("SIGTERM", this.cleanupAndExit);
    process.on("uncaughtException", this.handleException);
  }

  /**
   * Stop the TUI engine (exit raw mode, show cursor, restore screen buffer).
   */
  stop() {
    process.stdin.off("data", this.handleInput);
    process.stdout.off("resize", this.handleResize);
    process.stdin.setRawMode(false);
    process.stdin.pause();

    // Restore screen buffer
    process.stdout.write("\x1b[?1049l");
    // Show cursor
    process.stdout.write("\x1b[?25h");

    process.off("SIGINT", this.cleanupAndExit);
    process.off("SIGTERM", this.cleanupAndExit);
    process.off("uncaughtException", this.handleException);
  }

  private cleanupAndExit = () => {
    this.stop();
    process.exit(0);
  };

  private handleException = (err: Error) => {
    this.stop();
    console.error("Fatal exception inside TUI:", err);
    process.exit(1);
  };

  private handleInput = (data: Buffer) => {
    const key = data.toString();
    // Handle Ctrl+C globally for safety
    if (key === "\x03") {
      this.cleanupAndExit();
      return;
    }
    for (const cb of this.keyCallbacks) {
      cb(key);
    }
  };

  private handleResize = () => {
    this.updateSize();
    this.initBuffer();
    for (const cb of this.resizeCallbacks) {
      cb();
    }
  };

  onKey(callback: (key: string) => void) {
    this.keyCallbacks.push(callback);
  }

  onResize(callback: () => void) {
    this.resizeCallbacks.push(callback);
  }

  /**
   * Clears the character buffer.
   */
  clear() {
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const cell = this.buffer[y]?.[x];
        if (cell) {
          cell.char = " ";
          cell.fg = TuiEngine.FG_PRIMARY;
          cell.bg = TuiEngine.BG_DEFAULT;
        }
      }
    }
  }

  /**
   * Write text to a specific cell position.
   */
  writeCell(x: number, y: number, char: string, fg: string = TuiEngine.FG_PRIMARY, bg: string = TuiEngine.BG_DEFAULT) {
    if (x >= 0 && x < this.width && y >= 0 && y < this.height) {
      const row = this.buffer[y];
      if (row) {
        const cell = row[x];
        if (cell) {
          cell.char = char;
          cell.fg = fg;
          cell.bg = bg;
        }
      }
    }
  }

  /**
   * Writes a string horizontally starting at (x, y).
   */
  writeString(x: number, y: number, text: string, fg: string = TuiEngine.FG_PRIMARY, bg: string = TuiEngine.BG_DEFAULT, maxWidth?: number) {
    let currentX = x;
    const limit = maxWidth !== undefined ? Math.min(text.length, maxWidth) : text.length;
    for (let i = 0; i < limit; i++) {
      if (currentX >= this.width) break;
      const char = text[i];
      if (char !== undefined) {
        this.writeCell(currentX, y, char, fg, bg);
      }
      currentX++;
    }
  }


  /**
   * Draws a box with borders.
   */
  drawBox(
    x: number,
    y: number,
    w: number,
    h: number,
    title?: string,
    focused: boolean = false,
    fgBorder: string = TuiEngine.FG_MUTED,
    bg: string = TuiEngine.BG_DEFAULT
  ) {
    const borderFg = focused ? TuiEngine.FG_HIGHLIGHT : fgBorder;
    
    // Borders character sets (Single line if not focused, Double line if focused)
    const tl = focused ? "╔" : "┌";
    const tr = focused ? "╗" : "┐";
    const bl = focused ? "╚" : "└";
    const br = focused ? "╝" : "┘";
    const horiz = focused ? "═" : "─";
    const vert = focused ? "║" : "│";

    // Fill background and draw left/right borders
    for (let row = y; row < y + h; row++) {
      for (let col = x; col < x + w; col++) {
        if (row === y || row === y + h - 1 || col === x || col === x + w - 1) {
          // It's a border cell, wait for border drawing below
        } else {
          this.writeCell(col, row, " ", TuiEngine.FG_PRIMARY, bg);
        }
      }
    }

    // Horizontal borders
    for (let i = x + 1; i < x + w - 1; i++) {
      this.writeCell(i, y, horiz, borderFg, bg);
      this.writeCell(i, y + h - 1, horiz, borderFg, bg);
    }

    // Vertical borders
    for (let i = y + 1; i < y + h - 1; i++) {
      this.writeCell(x, i, vert, borderFg, bg);
      this.writeCell(x + w - 1, i, vert, borderFg, bg);
    }

    // Corners
    this.writeCell(x, y, tl, borderFg, bg);
    this.writeCell(x + w - 1, y, tr, borderFg, bg);
    this.writeCell(x, y + h - 1, bl, borderFg, bg);
    this.writeCell(x + w - 1, y + h - 1, br, borderFg, bg);

    // Draw Title if provided
    if (title) {
      const displayTitle = ` ${title} `;
      const titleLen = displayTitle.length;
      if (titleLen < w - 4) {
        const titleX = x + Math.floor((w - titleLen) / 2);
        this.writeString(titleX, y, displayTitle, focused ? TuiEngine.FG_HIGHLIGHT : TuiEngine.FG_PRIMARY, bg);
      }
    }
  }

  /**
   * Compiles the grid buffer to a single stdout draw call.
   */
  render() {
    let out = "\x1b[H"; // Cursor to home position
    let lastFg = "";
    let lastBg = "";

    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const cell = this.buffer[y]?.[x];
        if (!cell) continue;

        if (cell.fg !== lastFg || cell.bg !== lastBg) {
          out += TuiEngine.RESET + cell.fg + cell.bg;
          lastFg = cell.fg;
          lastBg = cell.bg;
        }
        out += cell.char;
      }
      // Avoid printing trailing newline at the bottom of the terminal to prevent scrolling
      if (y < this.height - 1) {
        out += "\n";
      }
    }

    process.stdout.write(out);
  }
}
