/**
 * The list code: a short, stable, non-secret label of a list, made of the first 8 characters of its `list_id` (which
 * is already in clear in `list.json`), e.g. "ABCD-EFGH". It names the list's folder on storages where folder names are
 * visible to others (Google Drive: "Strandbox · ABCD-EFGH"), so that a folder can be matched with its list in the app
 * without revealing the list name. It is a label, not an identifier: two lists may share a code (2^-40).
 */
export function listCode(listId: string): string {
  const c = listId.slice(0, 8).toUpperCase();
  return c.length > 4 ? `${c.slice(0, 4)}-${c.slice(4)}` : c;
}
