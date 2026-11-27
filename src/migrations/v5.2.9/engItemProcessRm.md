# eng_item_process RM (Prime Process)

Part of [5.2.9.md](./5.2.9.md).  
FE: [prime-process-rm.md](../../../../frontend/readme/module-flow/engineering/prime-process-rm.md)

## What

| Store | Content |
|-------|---------|
| Column `rm_items` | Plan RM — `[{ rm_item_dcode, rm_item_code, rm_item_desc }]` |
| `rm_item_code` | Short IMS **Item_Code** (e.g. `W10A4.34`) — not the description |
| `rm_item_desc` | IMS **ItemDesc** (e.g. `WIRE HHB 1010 4.34-4.36.`) |
| `process` JSON | Stages / machines only — **no** nested RM |

Labels always come from live IMS on save / boot backfill (`labelRmItemsLive`).

## Files

| File | Role |
|------|------|
| `item_process.table.js` | `ensureColumns` `rm_items` |
| `engItemProcessRmBackfill.js` | Put `rm_items` after `process`; fill from JSON RM; strip nested RM |

## Source of truth

| Surface | RM source |
|---------|-----------|
| Prime Process **form** (select item) | eng `rm_items`, else Item RM Master (prefill only) |
| Maintain JC process plan | eng `rm_items` only (`loadPrimeProcesses` / `loadStages`) |

Form helper: `planRmByPrimeItems(..., { storeFallback: true })`. Shortage utils unchanged.

## Flow

Prime Item → RM select → stages/machines → Save → column + clean JSON.  
JC / Plan / Shortage: `loadStages` stamps column onto RM-wire processes.

## Smoke

1. Restart backend (column + backfill).  
2. SQL: prime `rm_items` filled; `process` has no nested `rm_items`.  
3. Prime form prefills / save; JC shows same RM.
