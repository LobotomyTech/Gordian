/**
 * Page-side half of the frame hooks, evaluated in every document of a tab (all frames) before page
 * scripts run. `installPageHooks` is serialised with `Function.toString`, so it must stay
 * self-contained: no imports, no references to module scope.
 */

/** Key of the message the hooks post to the top frame; must match tab-preload.cjs. */
export const PRINT_MESSAGE_KEY = "__printRequest";

type AnyFunction = (...args: never[]) => unknown;
type Writable = Blob | BufferSource | string;
type WriteCommand =
  | { type: "write"; data: Writable; position?: number }
  | { type: "seek"; position: number }
  | { type: "truncate"; size: number };
interface PickerType {
  accept?: Record<string, string | string[]>;
}
interface PickerOptions {
  multiple?: boolean;
  types?: PickerType[];
  suggestedName?: string;
}

function installPageHooks(printMessageKey: string): void {
  // Long enough for the download to start before the Blob URL is released.
  const OBJECT_URL_TTL_MS = 60_000;
  const FALLBACK_SAVE_NAME = "download";
  // Captured before page scripts run, so pages cannot intercept the print request.
  const postMessage = window.postMessage;
  const topWindow = window.top ?? window;

  const nativeText = new WeakMap<object, string>();
  const toStringProxy = new Proxy(Function.prototype.toString, {
    apply(target, thisArg: unknown, args: unknown[]) {
      const text = typeof thisArg === "function" ? nativeText.get(thisArg) : undefined;
      return text ?? Reflect.apply(target, thisArg, args);
    }
  });
  nativeText.set(toStringProxy, "function toString() { [native code] }");
  Object.defineProperty(Function.prototype, "toString", { value: toStringProxy, writable: true, configurable: true });

  /** Replaces `owner[name]` keeping the original property attributes and a native-looking source. */
  function replace(owner: object, name: string, impl: AnyFunction): void {
    const descriptor = Object.getOwnPropertyDescriptor(owner, name);
    if (!descriptor || typeof descriptor.value !== "function") {
      return;
    }
    Object.defineProperty(impl, "length", { value: (descriptor.value as AnyFunction).length });
    nativeText.set(impl, `function ${name}() { [native code] }`);
    Object.defineProperty(owner, name, { ...descriptor, value: impl });
  }

  function abortError(): DOMException {
    return new DOMException("The user aborted a request.", "AbortError");
  }

  function requireActivation(): void {
    const activation = (navigator as unknown as { userActivation?: { isActive: boolean } }).userActivation;
    if (activation && !activation.isActive) {
      throw new DOMException("Must be handling a user gesture to show a file picker.", "SecurityError");
    }
  }

  function acceptList(types: PickerType[] | undefined): string {
    const tokens: string[] = [];
    for (const type of types ?? []) {
      for (const [mime, extensions] of Object.entries(type.accept ?? {})) {
        tokens.push(mime, ...(Array.isArray(extensions) ? extensions : [extensions]));
      }
    }
    return [...new Set(tokens)].join(",");
  }

  function makeHandle(name: string, readFile: () => File, openWritable?: () => WritableStream): object {
    const handleClass = (globalThis as unknown as { FileSystemFileHandle?: { prototype: object } }).FileSystemFileHandle;
    const handle: Record<string, unknown> = Object.create(handleClass?.prototype ?? Object.prototype);
    const granted = async () => "granted";
    Object.defineProperties(handle, {
      kind: { value: "file", enumerable: true },
      name: { value: name, enumerable: true },
      getFile: { value: async () => readFile() },
      queryPermission: { value: granted },
      requestPermission: { value: granted },
      isSameEntry: { value: async (other: unknown) => other === handle },
      createWritable: {
        value: async () => {
          if (!openWritable) {
            throw new DOMException("The request is not allowed.", "NotAllowedError");
          }
          return openWritable();
        }
      }
    });
    return handle;
  }

  function pickFiles(options: PickerOptions | undefined): Promise<File[]> {
    return new Promise<File[]>((resolve, reject) => {
      // The click goes through the intercepted file chooser, so the choice becomes an approval.
      const input = document.createElement("input");
      input.type = "file";
      input.multiple = options?.multiple === true;
      input.accept = acceptList(options?.types);
      input.addEventListener("change", () => {
        const files = Array.from(input.files ?? []);
        if (files.length > 0) {
          resolve(files);
        } else {
          reject(abortError());
        }
      }, { once: true });
      input.addEventListener("cancel", () => reject(abortError()), { once: true });
      input.click();
    });
  }

  function saveAs(name: string, content: Blob): void {
    // A download link never opens a save panel here: the browser stores it in the download folder.
    const link = document.createElement("a");
    const url = URL.createObjectURL(content);
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), OBJECT_URL_TTL_MS);
  }

  function bufferedWritable(name: string, onClose: (content: Blob) => void): WritableStream {
    let content = new Blob([]);
    let cursor = 0;
    const apply = (chunk: Writable | WriteCommand) => {
      const isCommand = typeof chunk === "object" && !(chunk instanceof Blob) && "type" in chunk;
      const command = isCommand ? (chunk as WriteCommand) : { type: "write" as const, data: chunk as Writable };
      if (command.type === "seek") {
        cursor = command.position;
      } else if (command.type === "truncate") {
        content = command.size <= content.size
          ? content.slice(0, command.size)
          : new Blob([content, new Uint8Array(command.size - content.size)]);
        cursor = Math.min(cursor, command.size);
      } else {
        const data = new Blob([command.data]);
        const at = command.position ?? cursor;
        content = new Blob([content.slice(0, at), data, content.slice(at + data.size)]);
        cursor = at + data.size;
      }
    };
    const stream = new WritableStream<Writable | WriteCommand>({
      write: (chunk) => apply(chunk),
      close: () => onClose(new File([content], name))
    });
    const viaWriter = async (chunk: Writable | WriteCommand) => {
      const writer = stream.getWriter();
      try {
        await writer.write(chunk);
      } finally {
        writer.releaseLock();
      }
    };
    Object.defineProperties(stream, {
      write: { value: viaWriter },
      seek: { value: (position: number) => viaWriter({ type: "seek", position }) },
      truncate: { value: (size: number) => viaWriter({ type: "truncate", size }) }
    });
    return stream;
  }

  // Method shorthand gives the replacements what native functions have: no prototype, no `new`.
  const hooks = {
    print(): void {
      // The top frame's preload takes this message before any page listener and asks the browser.
      const request = { [printMessageKey]: { title: document.title, url: location.href } };
      Reflect.apply(postMessage, topWindow, [request, "*"]);
    },
    showOpenFilePicker(options?: PickerOptions): Promise<object[]> {
      return Promise.resolve()
        .then(() => {
          requireActivation();
          return pickFiles(options);
        })
        .then((files) => files.map((file) => makeHandle(file.name, () => file)));
    },
    showSaveFilePicker(options?: PickerOptions): Promise<object> {
      return Promise.resolve().then(() => {
        requireActivation();
        const name = options?.suggestedName || FALLBACK_SAVE_NAME;
        let saved = new File([], name);
        return makeHandle(name, () => saved, () =>
          bufferedWritable(name, (content) => {
            saved = new File([content], name);
            saveAs(name, content);
          })
        );
      });
    },
    showDirectoryPicker(): Promise<never> {
      return Promise.resolve().then(() => {
        requireActivation();
        throw abortError();
      });
    }
  };
  for (const [name, impl] of Object.entries(hooks)) {
    replace(window, name, impl);
  }
}

/** Source for `Page.addScriptToEvaluateOnNewDocument`. */
export const PAGE_HOOKS_SOURCE = `(${installPageHooks.toString()})(${JSON.stringify(PRINT_MESSAGE_KEY)});`;
