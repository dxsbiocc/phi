/**
 * Four-tier concentric border-radius tokens for the Settings surface
 * (multipliers of `theme.shape.borderRadius = 8px`):
 *
 * - L0 `shell` (`2.5` -> `20px`): Outer Settings modal shell (`.MuiDialog-paper`).
 * - L1 `card` (`1.5` -> `12px`): Primary grouping cards (`<Paper variant="outlined">`, `<Card>`, radio option cards).
 * - L2 `navRow` (`1.25` -> `10px`) & `control` (`1` -> `8px`):
 *   Sidebar category rows (`10px`), interactive controls (`Button`, `OutlinedInput`, `Select`,
 *   `ToggleButtonGroup`, clickable/deletable `Chip`s), nested inner sub-containers, and `36-42px` card icon tiles.
 * - L3 `navIcon` (`0.875` -> `7px`) & `badge` (`0.75` -> `6px`):
 *   `32x32` sidebar category icon tile (`7px` concentric inside `48px` / `10px` row),
 *   `28x28` row icon badges (`6px`), and read-only status/count/shortcut badges (`6px`).
 */
export const SETTINGS_RADIUS = {
  shell: 2.5,
  card: 1.5,
  navRow: 1.25,
  control: 1,
  navIcon: 0.875,
  badge: 0.75
} as const
