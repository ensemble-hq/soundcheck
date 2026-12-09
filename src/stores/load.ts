/** Loads an optional package a store needs, or says how to add it. */
export async function optional<T>(pkg: string, what: string): Promise<T> {
  try {
    return (await import(pkg)) as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") throw new Error(`${what} needs the "${pkg}" package: npm i ${pkg}`);
    throw e;
  }
}

/** A connection URL with its password taken out, for messages. */
export function safeUrl(url: string): string {
  try {
    const u = new URL(url);
    u.password = "";
    u.username = "";
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return "(the configured URL)";
  }
}
