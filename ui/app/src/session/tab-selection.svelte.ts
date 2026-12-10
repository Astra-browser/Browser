import { SvelteSet } from "svelte/reactivity";

const selected = new SvelteSet<string>();
let currentTab: string | null = null;
let currentSpace: string | null = null;
export const isSelected = (id: string) => selected.has(id);
export const ids = () => [...selected];
export function clear() {
  selected.clear();
}
export function selectAll(ids: string[]) {
  selected.clear();
  for (const id of ids) selected.add(id);
}
export function toggle(id: string) {
  if (selected.has(id)) selected.delete(id);
  else selected.add(id);
}
export function retain(ids: string[]) {
  for (const id of selected) if (!ids.includes(id)) selected.delete(id);
}
export function follow(tab: string | null, space: string | null, live: string[]) {
  if (tab !== currentTab || space !== currentSpace) clear();
  currentTab = tab;
  currentSpace = space;
  retain(live);
}
