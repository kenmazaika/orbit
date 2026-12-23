// Action-item presentation helpers shared by Inbox (batch items) and Work (plan card).
//
// `details.items` / `plan.items` carry the structured list of things a decision is
// about; the human-readable grouping lives beside it in `details.groups`. K17 found
// the two were never joined: the Inbox printed the raw group letter ("A") and the
// Work plan printed nothing. These helpers join them in one place so both surfaces
// agree, and keep every count grammatical ("1 item", never "1 items").

/** 1 item / 12 items — the count word agrees with the number. */
export function countLabel(n, singular = 'item', plural = `${singular}s`) {
  const total = Number(n) || 0;
  return `${total} ${total === 1 ? singular : plural}`;
}

const str = (v) => String(v == null ? '' : v).trim();

/**
 * Read `details.groups` in any of the shapes an agent or an older Inbox item uses:
 *
 *   [{ id: 'A', name: 'Newsletter submissions' }, ...]   (the documented shape)
 *   [{ id: 'A', label: '…' }] / [{ key, title }] / ['A', 'B']
 *   { A: 'Newsletter submissions', B: '…' }              (map form)
 *   legacy numeric `5` (no names — returns null)
 *
 * Returns an array of `{ id, name }` or `null` when there is nothing to map.
 */
export function groupEntries(groups) {
  if (!groups || typeof groups === 'number') return null;
  const out = [];
  if (Array.isArray(groups)) {
    for (const entry of groups) {
      if (typeof entry === 'string') {
        const name = str(entry);
        if (name) out.push({ id: name, name });
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;
      const id = str(entry.id ?? entry.key ?? entry.code ?? entry.group);
      const name = str(entry.name ?? entry.label ?? entry.title);
      if (id && name) out.push({ id, name });
    }
  } else if (typeof groups === 'object') {
    for (const [id, value] of Object.entries(groups)) {
      const name = typeof value === 'string' ? str(value) : str(value && value.name);
      if (id && name) out.push({ id: str(id), name });
    }
  }
  return out.length ? out : null;
}

/** The readable name for a group id, falling back to the id itself (or null). */
export function groupLabelFor(groups, id) {
  const key = str(id);
  if (!key) return null;
  const entries = groupEntries(groups);
  if (!entries) return key;
  const hit = entries.find((e) => e.id === key) || entries.find((e) => e.id.toLowerCase() === key.toLowerCase());
  return hit ? hit.name : key;
}
