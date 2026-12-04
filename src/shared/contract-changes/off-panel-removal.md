# Off-panel removal

Adds the local `inf:plugins:off-panels` inventory and an optional confirmed inventory row to `inf:plugins:remove` to distinguish an own panel from an added panel while panels are off.
The deletion owner rechecks the confirmed target and shared-data warning before removing it.
The inventory marks a row when another custom panel shares its saved data.
Older views keep their existing removal request and do not show the inventory.
