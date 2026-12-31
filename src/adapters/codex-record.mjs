// A Codex window that runs on its own tells nobody what it does, but the file of its thread has it: when turns begin and end,
// the last words of each, and which queued messages were read. Observed on codex-cli 0.180.0.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

const MARK = /"type":"(task_started|task_complete|turn_aborted|item_completed)"/;
/** As much of an old thread as is read to see what it is doing now. */
const TAIL = 1_000_000;

function eventOf(line) {
  if (!MARK.test(line)) return [];
  let payload;
  try { ({ payload } = JSON.parse(line)); } catch { return []; } // the first line of a tail is cut
  switch (payload?.type) {
    case 'task_started': return [{ type: 'started' }];
    case 'task_complete': return [{ type: 'ended', text: payload.last_agent_message ?? '' }];
    case 'turn_aborted': return [{ type: 'ended', stopped: payload.reason ?? 'aborted' }];
    case 'item_completed': return payload.item?.type === 'UserMessage' && payload.item.client_id ? [{ type: 'read', id: payload.item.client_id }] : [];
    default: return [];
  }
}

/** Returns a function that gives what happened since it was last called. The first time, that is the recent past. */
export function follow(path) {
  let offset = null;
  return () => {
    const file = openSync(path, 'r');
    try {
      const { size } = fstatSync(file);
      const cut = offset === null && size > TAIL;
      offset ??= cut ? size - TAIL : 0;
      if (size <= offset) return [];
      const chunk = Buffer.alloc(size - offset);
      const end = chunk.subarray(0, readSync(file, chunk, 0, chunk.length, offset)).lastIndexOf(10) + 1;
      offset += end;
      const events = chunk.toString('utf8', 0, end).split('\n').flatMap(eventOf);
      // So much without a mark is the middle of a long turn.
      return cut && !events.some((e) => e.type !== 'read') ? [{ type: 'started' }, ...events] : events;
    } finally { closeSync(file); }
  };
}
