/**
 * Melview command strings for unitcommand.aspx. Several commands are sent
 * together as one comma-separated string, e.g. "PW1,MD1,TS21.5".
 */
export interface Command {
  /** Commands with the same key replace each other when queued together. */
  key: string;
  text: string;
}

const ORDER = ['PW', 'MD', 'TS', 'FS', 'AV', 'AH'];

export const power = (on: boolean): Command => ({ key: 'PW', text: on ? 'PW1' : 'PW0' });
export const mode = (code: number): Command => ({ key: 'MD', text: `MD${code}` });
export const temperature = (value: number): Command => ({ key: 'TS', text: `TS${value}` });
export const fanSpeed = (code: number): Command => ({ key: 'FS', text: `FS${code}` });
export const vaneVertical = (code: number): Command => ({ key: 'AV', text: `AV${code}` });
export const vaneHorizontal = (code: number): Command => ({ key: 'AH', text: `AH${code}` });
export const zone = (id: number | string, on: boolean): Command => ({ key: `Z${id}`, text: `Z${id}${on ? 1 : 0}` });

/** Merge commands (later ones win per key) and join them, power first. */
export function joinCommands(commands: Command[]): string {
  const byKey = new Map<string, Command>();
  for (const c of commands) {
    byKey.delete(c.key);
    byKey.set(c.key, c);
  }
  const rank = (key: string) => {
    const i = ORDER.indexOf(key);
    return i < 0 ? ORDER.length : i;
  };
  return [...byKey.values()]
    .sort((a, b) => rank(a.key) - rank(b.key))
    .map(c => c.text)
    .join(',');
}
