/**
 * Where a streamed download is written. Browsers with the File System Access
 * API (Chromium) write each piece straight to the file the person picked, so
 * the page never holds the whole result. Others collect the pieces and save
 * them at the end, which keeps the file in memory until then.
 */

export interface FileSink {
  /** True when pieces go straight to disk. */
  readonly streamsToDisk: boolean;
  write(text: string): Promise<void>;
  /** Keep what was written. */
  close(): Promise<void>;
  /** Throw away what was written. */
  abort(): Promise<void>;
}

interface WritableFile {
  write(data: string): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

interface SaveFileHandle {
  createWritable(): Promise<WritableFile>;
}

interface SavePickerOptions {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}

type SavePicker = (options: SavePickerOptions) => Promise<SaveFileHandle>;

function isSavePicker(value: unknown): value is SavePicker {
  return typeof value === "function";
}

function savePicker(): SavePicker | null {
  if (typeof window === "undefined") return null;
  const candidate: unknown = Reflect.get(window, "showSaveFilePicker");
  return isSavePicker(candidate) ? (options) => candidate.call(window, options) : null;
}

/** True when this browser can write a download to disk as it arrives. */
export function canStreamToDisk(): boolean {
  return savePicker() !== null;
}

function memorySink(filename: string, mime: string): FileSink {
  // Blobs, not strings: the browser may keep them outside the JS heap.
  let parts: Blob[] = [];
  return {
    streamsToDisk: false,
    async write(text: string): Promise<void> {
      parts.push(new Blob([text]));
    },
    async close(): Promise<void> {
      const url = URL.createObjectURL(new Blob(parts, { type: mime }));
      parts = [];
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      URL.revokeObjectURL(url);
    },
    async abort(): Promise<void> {
      parts = [];
    },
  };
}

/**
 * Open the place a download is written. Must be called from a click: the
 * save picker needs a user gesture. Returns null when the person dismissed
 * the picker.
 */
export async function openFileSink(filename: string, mime: string, extension: string): Promise<FileSink | null> {
  const picker = savePicker();
  if (!picker) return memorySink(filename, mime);

  let handle: SaveFileHandle;
  try {
    handle = await picker({ suggestedName: filename, types: [{ description: `${extension.toUpperCase()} file`, accept: { [mime]: [`.${extension}`] } }] });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return null;
    throw error;
  }
  const writable = await handle.createWritable();
  return {
    streamsToDisk: true,
    write: (text: string): Promise<void> => writable.write(text),
    close: (): Promise<void> => writable.close(),
    abort: (): Promise<void> => writable.abort(),
  };
}
