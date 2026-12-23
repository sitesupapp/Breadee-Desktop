// The Dine-In table map.
//
// Column counts come from the SAME measured-width resolver Takeaway uses, so
// Windows display scaling behaves identically across both routes and there is
// only one place to change a tier. The grid scrolls on its own - the page never
// does.

import { forwardRef } from "react";
import { Badge, Button, EmptyState, ErrorState, Input, Skeleton, StatusDot } from "@/components/ui";
import { TableCard, TableStateBadge } from "@/components/pos/TableCard";
import type { LayoutSpec } from "@/lib/layout";
import type { TableMap as TableMapModel, TableSummary } from "@/types/tables";

export type TableMapProps = {
  map: TableMapModel;
  visible: TableSummary[];
  layout: LayoutSpec;
  selectedTableId: string | null;
  focusedTableId: string | null;
  loading: boolean;
  refreshing: boolean;
  stale: boolean;
  /** The map shown was restored from the local cache (backend unreachable). */
  offline: boolean;
  error: string | null;
  query: string;
  now: number;
  onQueryChange: (q: string) => void;
  onSelect: (id: string) => void;
  onRetry: () => void;
  /** Open a table by name when the branch has none configured (1.0.4). */
  onOpenTable: () => void;
  /** Take the operator to where capacity is set. */
  onConfigureTables: () => void;
  /** Whether this operator may open a table at all. */
  canOpenTable: boolean;
};

export const TableMap = forwardRef<HTMLInputElement, TableMapProps>(function TableMap(props, searchRef) {
  const { map, visible, layout } = props;
  const checkBills = map.tables.filter((t) => t.check_bill).length;

  return (
    <>
      <div className="mb-3 flex shrink-0 flex-wrap items-center gap-2">
        {/* The visible table Search Bar is intentionally hidden on the Dine-in
            route (product request). Kept in the DOM but visually hidden
            (sr-only) so the query/filter plumbing is preserved; the Ctrl+F
            shortcut that used to focus it has been removed from the keyboard
            model entirely (see DineInWorkspace useShortcuts and
            lib/keyboard/shortcuts.ts), so nothing can focus this invisible
            field. The status badges beside it (free / occupied / configured)
            stay visible, and tables are browsed with the arrows / grid. */}
        <div className="sr-only">
          <Input
            ref={searchRef}
            value={props.query}
            onChange={(e) => props.onQueryChange(e.target.value)}
            placeholder="Search tables (Ctrl+F)"
            className="max-w-xs"
          />
        </div>
        <TableStateBadge state="available">{map.available} free</TableStateBadge>
        <TableStateBadge state="occupied">{map.occupied} occupied</TableStateBadge>
        {checkBills > 0 && <TableStateBadge state="check_bill">{checkBills} check bill</TableStateBadge>}
        <Badge tone="blue">{map.configured} configured</Badge>
        {props.offline && (
          <Badge tone="amber" title="Showing the last synced table map. Reconnect to open, pay, move or close a table.">
            <StatusDot tone="amber" />
            Offline — last synced tables
          </Badge>
        )}
        {props.refreshing && (
          <Badge tone="slate">
            <StatusDot tone="slate" />
            Refreshing
          </Badge>
        )}
        {props.stale && !props.refreshing && !props.offline && (
          <Badge tone="amber" title="This map may be out of date">
            <StatusDot tone="amber" />
            May be out of date
          </Badge>
        )}
        {/* Operationally useful: explains why a free legacy table is not shown. */}
        {map.legacy_hidden > 0 && (
          <Badge tone="slate" title="Free non-configured tables are hidden by the server">
            {map.legacy_hidden} legacy hidden
          </Badge>
        )}
      </div>

      {props.loading && (
        <div
          className="grid flex-1 content-start gap-3"
          style={{ gridTemplateColumns: `repeat(${layout.menuColumns}, minmax(0, 1fr))` }}
        >
          {Array.from({ length: layout.menuColumns * 2 }).map((_, i) => (
            <Skeleton key={i} className="h-[110px]" />
          ))}
        </div>
      )}

      {!props.loading && props.error && (
        <ErrorState title="The table map could not be loaded" message={props.error} onRetry={props.onRetry} />
      )}

      {/* A branch with no configured tables is NOT a broken branch. Until 1.0.4
          this said table configuration lives in the web app and stopped there,
          which left Dine-in with no way forward on a till whose capacity had
          never been set - and a restaurant with customers at tables cannot wait
          for someone to open a browser. Capacity and taking an order are two
          different things, so the empty state offers both: open one now, or go
          and configure the floor properly. */}
      {!props.loading && !props.error && visible.length === 0 && (
        <EmptyState
          title={map.tables.length === 0 ? "No configured tables" : "No tables match"}
          hint={
            map.tables.length === 0
              ? "You can still open a table by name, or set this branch's capacity."
              : "Try a different search."
          }
          action={
            map.tables.length === 0 ? (
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button
                  size="lg"
                  onClick={props.onOpenTable}
                  disabled={!props.canOpenTable}
                  title={props.canOpenTable ? undefined : "You do not have permission to open a table."}
                >
                  Open table
                </Button>
                <Button variant="ghost" size="lg" onClick={props.onConfigureTables}>
                  Configure tables
                </Button>
              </div>
            ) : undefined
          }
        />
      )}

      {!props.loading && !props.error && visible.length > 0 && (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1">
          <div
            className="grid gap-3"
            style={{ gridTemplateColumns: `repeat(${layout.menuColumns}, minmax(0, 1fr))` }}
          >
            {visible.map((t) => (
              <TableCard
                key={t.id}
                table={t}
                selected={t.id === props.selectedTableId}
                focused={t.id === props.focusedTableId}
                stale={props.stale}
                now={props.now}
                onSelect={() => props.onSelect(t.id)}
              />
            ))}
          </div>
        </div>
      )}
    </>
  );
});
