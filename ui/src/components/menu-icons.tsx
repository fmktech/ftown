/** The drawings of the menus, on 24 by 24, as lines. The first page has them, the map takes them from here: its own are in its part, which loads later. */
export const MENU_PATHS = {
  close: "M6 6l12 12M18 6 6 18",
  copy: "M8 8h12v12H8zM16 8V4H4v12h4",
  down: "M5 9l7 7 7-7",
  edit: "M4 20l1-4.5L16.5 4 20 7.5 8.5 19 4 20ZM14 6.5l3.5 3.5",
  fold: "M8 5h8v5H8zM12 20v-6M9 17l3-3 3 3",
  folder: "M3 6h6l2 2h10v11H3z",
  gear: "M4 7h9M17 7h3M4 17h3M11 17h9M15 5a2 2 0 1 0 0 4 2 2 0 0 0 0-4ZM9 15a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z",
  hand: "M4 8h13M13 4l4 4-4 4M20 16H7M11 12l-4 4 4 4",
  hide: "M3 12c2.5-4.500 5.500-6.500 9-6.500s6.500 2 9 6.500c-2.500 4.500-5.500 6.500-9 6.500S5.500 16.500 3 12ZM12 9.500a2.500 2.500 0 1 0 0 5 2.500 2.500 0 0 0 0-5ZM4 4l16 16",
  link: "M10 14l4-4M8 11l-2.5 2.5a3.5 3.5 0 0 0 5 5L13 16M16 13l2.5-2.5a3.5 3.5 0 0 0-5-5L11 8",
  plus: "M12 5v14M5 12h14",
  pr: "M6 8.5v7M6 3.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM6 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM18 15.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5ZM18 15.5V10a4 4 0 0 0-4-4h-2.5M14 3.5 11.5 6 14 8.5",
  stop: "M6 6h12v12H6z",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13",
  up: "M5 15l7-7 7 7",
} as const;
export type MenuIconName = keyof typeof MENU_PATHS;

/** Never alone: the words stand beside it. */
export function MenuIcon({ name }: { name: MenuIconName }) {
  return <svg className="menu-icon" viewBox="0 0 24 24" aria-hidden="true"><path d={MENU_PATHS[name]} /></svg>;
}
