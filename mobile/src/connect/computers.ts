// Computers paired through Quick connect, in the OS secure store beside the Connect secrets
// (each record holds its relay token): one item per computer, a list of their ids, and which
// connection the app uses now ('github' for PandaCode Connect, or a computer's id).
import { get, remove, set } from './secrets.ts';
import { parseComputer, type QuickComputer } from './quick-connect.ts';

const IDS = 'connect.qc.ids';
const ACTIVE = 'connect.active';
const item = (id: string) => `connect.qc.${id}`;
const ID = /^[0-9a-f-]{36}$/;

async function ids(): Promise<string[]> {
  try {
    const value = JSON.parse((await get(IDS)) ?? '[]');
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && ID.test(id)) : [];
  } catch {
    return [];
  }
}

/** Every stored computer; unreadable records are skipped. */
export async function listComputers(): Promise<QuickComputer[]> {
  const records = await Promise.all((await ids()).map(async id => parseComputer(await get(item(id)))));
  return records.filter((c): c is QuickComputer => c !== null);
}

export async function saveComputer(computer: QuickComputer): Promise<void> {
  await set(item(computer.id), JSON.stringify(computer));
  const list = await ids();
  if (!list.includes(computer.id)) await set(IDS, JSON.stringify([...list, computer.id]));
}

export async function removeComputer(id: string): Promise<void> {
  await remove(item(id));
  await set(IDS, JSON.stringify((await ids()).filter(other => other !== id)));
}

/** 'github', a computer's id, or null (nothing chosen yet: GitHub when signed in). */
export async function getActive(): Promise<string | null> {
  const value = await get(ACTIVE);
  return value === 'github' || (value && ID.test(value)) ? value : null;
}

export const setActive = (value: string) => set(ACTIVE, value);
