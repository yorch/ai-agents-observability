// The `notify` line in Codex's config.toml: insert, recognise and remove it.
//
// config.toml is the user's own file and we have no TOML writer, so every edit is
// textual and every edited text is parsed again before it is written.

/** File name of the wrapper script `notify` points at. */
export const NOTIFY_WRAPPER_NAME = 'aiot-notify.sh';

/**
 * A whole `notify = ["…/aiot-notify.sh"]` assignment (indented, commented at the end
 * and spread over lines included). Not anchored to the top level on purpose: earlier
 * versions appended the line at the end of the file, where it became a key of
 * whatever table came last (`features.notify`), and those have to go too.
 */
const OWN_NOTIFY =
  /^[ \t]*notify[ \t]*=[ \t]*\[\s*(?:"(?:\\.|[^"\\\n])*aiot-notify\.sh"|'[^'\n]*aiot-notify\.sh')\s*,?\s*\][ \t]*(?:#[^\n]*)?(?:\r?\n|$)/gm;

export type NotifyEdit =
  /** `text` is the new file content; null when the file is already right. */
  | { kind: 'ok'; text: string | null }
  /**
   * The user has their own `notify`; Codex accepts only one. `text` is the file without the
   * lines aiot left in it (a second `notify` makes the whole file invalid), null when none.
   */
  | { kind: 'taken'; current: string; text: string | null }
  /** Another program's `notify` calls our wrapper (Codex's computer-use helper chains this way). */
  | { kind: 'chained' };

function splitBom(raw: string): [bom: string, text: string] {
  return raw.startsWith('\ufeff') ? ['\ufeff', raw.slice(1)] : ['', raw];
}

/** Bun's TOML parser does not read all of TOML: dates and times fail, for one. */
function topLevelNotify(text: string): unknown {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (err) {
    throw new Error(
      `cannot parse it as TOML (${(err as Error).message}); not changed. If Codex accepts the ` +
        'file, it uses something the parser in aiot does not support, such as a date',
    );
  }
  return (parsed as { notify?: unknown }).notify;
}

function mentionsWrapper(notify: unknown): boolean {
  return JSON.stringify(notify)?.includes(NOTIFY_WRAPPER_NAME) ?? false;
}

/** Point the top-level `notify` at `wrapperPath`. Throws when `raw` cannot be parsed. */
export function addNotify(raw: string, wrapperPath: string): NotifyEdit {
  const [bom, text] = splitBom(raw);
  const base = text.replace(OWN_NOTIFY, '');
  const current = topLevelNotify(base);
  if (current !== undefined) {
    return mentionsWrapper(current)
      ? { kind: 'chained' }
      : {
          current: JSON.stringify(current),
          kind: 'taken',
          text: base === text ? null : bom + base,
        };
  }
  // The first line of a TOML file is the one place that is top-level whatever
  // follows. JSON's string escapes are a subset of a TOML basic string's.
  const edited = `notify = [${JSON.stringify(wrapperPath)}]\n${base}`;
  const written = topLevelNotify(edited);
  if (!Array.isArray(written) || written.length !== 1 || written[0] !== wrapperPath) {
    throw new Error('the edited file does not parse as expected; not changed');
  }
  const alreadyRight =
    [...text.matchAll(OWN_NOTIFY)].length === 1 &&
    JSON.stringify(topLevelNotify(text)) === JSON.stringify([wrapperPath]);
  return { kind: 'ok', text: alreadyRight ? null : bom + edited };
}

/** Remove every `notify` assignment aiot wrote. `text: null` when there was none. */
export function removeNotify(raw: string): NotifyEdit {
  const [bom, text] = splitBom(raw);
  const base = text.replace(OWN_NOTIFY, '');
  // Only a file that still names the wrapper needs parsing (and may fail to).
  if (base.includes(NOTIFY_WRAPPER_NAME) && mentionsWrapper(topLevelNotify(base))) {
    return { kind: 'chained' };
  }
  return { kind: 'ok', text: base === text ? null : bom + base };
}
