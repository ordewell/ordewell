import { execFileSync, spawn } from 'child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'fs';
import { homedir, tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  ATTACHMENT_TYPES, AttachmentError, MAX_ATTACHMENT_ORIGINAL_BYTES, MAX_IMAGE_BYTES, MAX_IMAGE_LONG_SIDE,
  attachmentName, inspectAttachment, isAttachmentMime,
  type Attachment, type AttachmentInspection, type AttachmentKind, type AttachmentMime,
} from '@ordewell/core';

/**
 * A file on the composer, checked and waiting for its message: the bytes in
 * base64, as the upload route takes them, since a session to upload to may
 * not exist until the message opens one. One given back with its words (a
 * rewind, a message taken out of the queue) is `kept`: the session holds it
 * already, so it goes again by reference and is never uploaded twice.
 */
export type ComposerFile = {
  name: string;
  mime: AttachmentMime;
  kind: AttachmentKind;
  bytes: number;
  width?: number;
  height?: number;
} & ({ data: string } | { kept: Attachment });

/** A file the session keeps, as the composer holds it once it is given back. */
export function keptFile(kept: Attachment): ComposerFile {
  const { name, mime, kind, bytes, width, height } = kept;
  return { name, mime, kind, bytes, ...(width !== undefined && height !== undefined ? { width, height } : {}), kept };
}

export type TakenFile = { file: ComposerFile } | { refused: string };

const MB = 1024 * 1024;
const megabytes = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`;

/**
 * `bytes` checked against the caps the daemon holds an attachment to. The
 * desktop shrinks an image to fit; the terminal has no canvas to, so an
 * image over them is refused with what to do instead.
 */
export function takeFile(bytes: Uint8Array, name: string): TakenFile {
  const shown = attachmentName(name, 'image/png');
  if (bytes.length === 0) return { refused: `${shown} is empty.` };
  const inspected = identify(bytes);
  if (!inspected) return { refused: `${shown} is not a PNG, JPEG or WebP image or a PDF.` };
  const image = inspected.kind === 'image';
  const resize = image ? ': resize it first.' : '.';
  if (bytes.length > MAX_ATTACHMENT_ORIGINAL_BYTES) {
    return { refused: `${shown} is ${megabytes(bytes.length)}, over the ${MAX_ATTACHMENT_ORIGINAL_BYTES / MB} MB a file may be${resize}` };
  }
  if (inspected instanceof AttachmentError) {
    if (inspected.code === 'attachment_too_large') return { refused: `${shown} is ${megabytes(bytes.length)}, over the ${MAX_IMAGE_BYTES / MB} MB an image may be${resize}` };
    if (inspected.code === 'attachment_dimensions') {
      // Core's refusal is where the size it read is told.
      const size = inspected.message.match(/(\d+)×(\d+)/);
      return { refused: `${shown} is ${size ? `${size[1]}×${size[2]} px` : 'too large'}, over ${MAX_IMAGE_LONG_SIDE} px on its long side${resize}` };
    }
    return { refused: `${shown} cannot be read as ${image ? 'an image' : 'a PDF'}.` };
  }
  const { mime, kind, width, height } = inspected;
  return {
    file: {
      name: attachmentName(name, mime), mime, kind, bytes: bytes.length,
      ...(width !== undefined && height !== undefined ? { width, height } : {}),
      data: Buffer.from(bytes).toString('base64'),
    },
  };
}

/**
 * What `bytes` are, by core's own check: the type its magic bytes match, with
 * what the check refused it for once it knew the type. None of ours, none.
 */
function identify(bytes: Uint8Array): AttachmentInspection | (AttachmentError & { kind: AttachmentKind }) | undefined {
  for (const mime of Object.keys(ATTACHMENT_TYPES)) {
    if (!isAttachmentMime(mime)) continue;
    try {
      return inspectAttachment(bytes, mime);
    } catch (err) {
      if (!(err instanceof AttachmentError) || err.code === 'attachment_mismatch') continue;
      return Object.assign(err, { kind: ATTACHMENT_TYPES[mime].kind });
    }
  }
  return undefined;
}

/** The extensions a dropped path must end in to be taken as a file rather than typed: what an attachment may be. */
const ATTACHABLE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.pdf']);

/**
 * The files a paste names, when all of it is paths to images or PDFs that
 * exist: what a terminal types when a file is dragged onto it, one path or
 * several separated by spaces. A POSIX terminal escapes a space with a
 * backslash (`My\ Shot.png`), others quote the path or send a `file://` URL.
 * Anything else, a path that is not there among them, is text to type: none.
 */
export function droppedPaths(text: string, { cwd, platform }: { cwd: string; platform: NodeJS.Platform }): string[] {
  const paths = namedFiles(text, platform).map((word) => filePath(word, cwd));
  return paths.every((file): file is string => !!file && isFile(file)) ? paths : [];
}

/**
 * Whether a paste may be dropped files, read from its text alone: every word
 * of it ends in an image's or a PDF's extension. Whether they are there is
 * `droppedPaths`'s to say.
 */
export function mayNameFiles(text: string, platform: NodeJS.Platform): boolean {
  return namedFiles(text, platform).length > 0;
}

function namedFiles(text: string, platform: NodeJS.Platform): string[] {
  const words = shellWords(text.trim(), platform !== 'win32');
  return words.every((word) => ATTACHABLE_EXTENSIONS.has(path.extname(word).toLowerCase())) ? words : [];
}

/**
 * Split on unquoted, unescaped whitespace: a shell's, space, tab and line
 * breaks only. A terminal escapes no other space, so a name holding one (macOS
 * puts U+202F before a screenshot's AM or PM) is one word. On Windows a
 * backslash separates folders, so it escapes nothing.
 */
function shellWords(text: string, backslashEscapes: boolean): string[] {
  const words: string[] = [];
  let word = '';
  let started = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && backslashEscapes && quote === '"' && i + 1 < text.length) word += text[++i];
      else word += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (ch === '\\' && backslashEscapes && i + 1 < text.length) { word += text[++i]; started = true; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      if (started) words.push(word);
      word = '';
      started = false;
      continue;
    }
    word += ch;
    started = true;
  }
  // An unclosed quote is not a path a terminal typed.
  if (quote) return [];
  if (started) words.push(word);
  return words;
}

function filePath(word: string, cwd: string): string | undefined {
  if (word.startsWith('file://')) {
    try {
      return fileURLToPath(word);
    } catch {
      return undefined;
    }
  }
  if (word === '~' || word.startsWith('~/')) return path.join(homedir(), word.slice(1));
  return path.resolve(cwd, word);
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** What reading the clipboard needs of the host: injected so a test drives each platform's helper without one. */
export interface ClipboardHelpers {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  hasBin(bin: string): boolean;
  /**
   * Runs `command` with `args`, `env` over the process's own, its stdout into
   * the file `stdoutTo` when given. Resolves with its exit code; rejects
   * when it cannot start.
   */
  run(command: string, args: readonly string[], options: { env?: Record<string, string>; stdoutTo?: string }): Promise<number>;
  /** Where the scratch folder is made; the system's temporary folder by default. */
  scratchRoot?: string;
}

export type ClipboardImage = { bytes: Uint8Array } | { message: string };

interface Helper {
  command: string;
  args(out: string): string[];
  env?(out: string): Record<string, string>;
  /** The helper prints the image rather than writing a file. */
  printsImage?: true;
}

/**
 * The PNG on a Mac's clipboard, written by AppleScript to the path it is
 * given as an argument, so no path is ever spliced into the script.
 */
const OSASCRIPT: Helper = {
  command: 'osascript',
  args: (out) => [
    '-e', 'on run argv',
    '-e', 'set f to open for access (POSIX file (item 1 of argv)) with write permission',
    '-e', 'try',
    '-e', 'write (the clipboard as «class PNGf») to f',
    '-e', 'on error e',
    '-e', 'close access f',
    '-e', 'error e',
    '-e', 'end try',
    '-e', 'close access f',
    '-e', 'end run',
    out,
  ],
};

/** Windows Forms reads the clipboard only from a single-threaded apartment; the path arrives in a variable, never in the script. */
const POWERSHELL: Helper = {
  command: 'powershell.exe',
  args: () => [
    '-NoProfile', '-NonInteractive', '-STA', '-Command',
    'Add-Type -AssemblyName System.Windows.Forms, System.Drawing; '
      + '$i = [System.Windows.Forms.Clipboard]::GetImage(); '
      + 'if ($null -eq $i) { exit 1 }; '
      + '$i.Save($env:ORDEWELL_PASTE_TO, [System.Drawing.Imaging.ImageFormat]::Png)',
  ],
  env: (out) => ({ ORDEWELL_PASTE_TO: out }),
};

const WL_PASTE: Helper = { command: 'wl-paste', args: () => ['--no-newline', '--type', 'image/png'], printsImage: true };
const XCLIP: Helper = { command: 'xclip', args: () => ['-selection', 'clipboard', '-t', 'image/png', '-o'], printsImage: true };

const NO_LINUX_HELPER = 'Pasting an image needs wl-paste (Wayland) or xclip (X11), and neither is installed: install one, or drag the image file in.';

/** The helper this host reads a clipboard image with, or why there is none. */
function clipboardHelper({ platform, env, hasBin }: ClipboardHelpers): Helper | string {
  if (platform === 'darwin') return OSASCRIPT;
  if (platform === 'win32') return POWERSHELL;
  // wl-paste is often installed on X11 too, where it cannot reach the clipboard.
  const order = env.WAYLAND_DISPLAY ? [WL_PASTE, XCLIP] : [XCLIP, WL_PASTE];
  return order.find((helper) => hasBin(helper.command)) ?? NO_LINUX_HELPER;
}

/**
 * The image on the system clipboard, read by this platform's helper into a
 * scratch folder that is removed after. A helper that is missing, cannot
 * start or finds no image is a message to show, never a throw.
 */
export async function readClipboardImage(helpers: ClipboardHelpers): Promise<ClipboardImage> {
  const helper = clipboardHelper(helpers);
  if (typeof helper === 'string') return { message: helper };
  const scratch = mkdtempSync(path.join(helpers.scratchRoot ?? tmpdir(), 'ordewell-paste-'));
  const out = path.join(scratch, 'clipboard.png');
  try {
    let status: number;
    try {
      status = await helpers.run(helper.command, helper.args(out), {
        ...(helper.env ? { env: helper.env(out) } : {}),
        ...(helper.printsImage ? { stdoutTo: out } : {}),
      });
    } catch (err) {
      return { message: `Could not read the clipboard: ${helper.command} did not start (${err instanceof Error ? err.message : String(err)}).` };
    }
    const bytes = status === 0 && existsSync(out) ? readFileSync(out) : undefined;
    return bytes && bytes.length > 0 ? { bytes: new Uint8Array(bytes) } : { message: 'The clipboard holds no image to paste.' };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** What an empty paste attaches the clipboard's image as. */
export const CLIPBOARD_IMAGE_NAME = 'clipboard.png';

/**
 * A dropped file, checked: one past the largest a file may be is refused
 * from its size alone, so a dropped video is never read into memory.
 */
export function takeDroppedFile(file: string): TakenFile {
  const name = path.basename(file);
  let size: number;
  try {
    size = statSync(file).size;
    if (size <= MAX_ATTACHMENT_ORIGINAL_BYTES) return takeFile(readFileSync(file), name);
  } catch (err) {
    return { refused: `Could not read ${name}: ${err instanceof Error ? err.message : String(err)}.` };
  }
  const resize = path.extname(file).toLowerCase() === '.pdf' ? '.' : ': resize it first.';
  return { refused: `${name} is ${megabytes(size)}, over the ${MAX_ATTACHMENT_ORIGINAL_BYTES / MB} MB a file may be${resize}` };
}

/** How long a clipboard helper may take before it is given up on: one waiting on a display that never answers. */
const HELPER_TIMEOUT_MS = 10_000;

/** This host's clipboard helpers, run as child processes. */
export function hostClipboardHelpers(): ClipboardHelpers {
  return {
    platform: process.platform,
    env: process.env,
    hasBin: (bin) => {
      try {
        execFileSync(process.platform === 'win32' ? 'where' : 'which', [bin], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    },
    run: (command, args, { env, stdoutTo }) => new Promise((resolve, reject) => {
      const out = stdoutTo ? openSync(stdoutTo, 'w') : undefined;
      try {
        const child = spawn(command, args, {
          env: { ...process.env, ...env },
          stdio: ['ignore', out ?? 'ignore', 'ignore'],
          windowsHide: true,
          timeout: HELPER_TIMEOUT_MS,
        });
        child.once('error', reject);
        child.once('close', (code) => resolve(code ?? 1));
      } finally {
        // The child holds its own copy of the descriptor.
        if (out !== undefined) closeSync(out);
      }
    }),
  };
}
