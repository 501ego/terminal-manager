import { Fragment, useState, type CSSProperties, type Dispatch, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { displayTitle, groupOf, tabSignal, type Action, type Profile, type Section, type State, type Tab } from "./tab-state";
import { edgeOf, nearestSlot, restoreTitleFocus, TabRow, type DropEdge, type DropTab } from "./tab-row";
import { TabMenu } from "./tab-menu";
import { resolveProfile } from "./settings";
import { leaves } from "./pane-layout";
import { CloseDialog } from "./close-dialog";
import { debugLog } from "./debug-log";

const PLUS_ICON = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <path d="M7 2.5v9M2.5 7h9" />
  </svg>
);

const SECTION_ICON = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M1.5 3h4l1.5 1.5h5.5v7h-11zM9.5 7v3M8 8.5h3" />
  </svg>
);

const TERMINAL_ICON = (
  <svg width="11" height="11" viewBox="0 0 11 11" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
    <path d="M2 3 4.5 5.5 2 8M6 8.5h3" />
  </svg>
);

/** Drag data type of a section header drag; tab drags carry the tab id as "text/plain". */
const SECTION_MIME = "application/x-tm-section";

/** Where the current drag would land: beside a tab row, beside a section block, or into a section's end. */
type DropHint = { kind: "tab" | "section"; id: string; edge: DropEdge } | { kind: "into"; id: string } | null;

function isSectionDrag(event: DragEvent): boolean {
  return event.dataTransfer.types.includes(SECTION_MIME);
}

function classes(...names: (string | false)[]): string {
  return names.filter(Boolean).join(" ");
}

function SectionHeader({
  section,
  dropInto,
  attention,
  dispatch,
  onDropTab,
  onTabDragOver,
  onDragEnd,
  onDelete,
}: Readonly<{
  section: Section;
  dropInto: boolean;
  /** Whether a tab hidden in this collapsed section waits for attention; the header blinks. */
  attention: boolean;
  dispatch: Dispatch<Action>;
  onDropTab: DropTab;
  onTabDragOver: (event: DragEvent) => void;
  onDragEnd: () => void;
  onDelete: () => void;
}>) {
  const [editing, setEditing] = useState(false);

  const commit = (name: string) => {
    dispatch({ type: "sectionRename", id: section.id, name });
    setEditing(false);
  };

  return (
    <div
      className={classes("section-header", section.collapsed && "collapsed", dropInto && "drop-into", attention && "attention")}
      draggable={!editing}
      onDragStart={(event) => event.dataTransfer.setData(SECTION_MIME, section.id)}
      onDragEnd={onDragEnd}
      onDragOver={onTabDragOver}
      onDrop={(event) => onDropTab(event, null, section.id)}
    >
      <button
        type="button"
        className="ib ib-24"
        aria-label="Toggle section"
        onClick={() => dispatch({ type: "sectionToggle", id: section.id })}
      >
        <svg className="chevron" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
          <path d="M3 4.5 6 7.5 9 4.5" />
        </svg>
      </button>
      {editing ? (
        <input
          className="menu-input"
          style={{ height: 22, minWidth: 0, flexGrow: 1 }}
          autoFocus
          defaultValue={section.name}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit(event.currentTarget.value);
            if (event.key === "Escape") {
              event.currentTarget.value = section.name;
              setEditing(false);
            }
          }}
          onBlur={(event) => commit(event.currentTarget.value)}
        />
      ) : (
        <span className="section-name" title={section.name} onDoubleClick={() => setEditing(true)}>
          {section.name}
        </span>
      )}
      <button
        type="button"
        className="ib ib-24"
        aria-label="Delete section"
        title="Delete section"
        onClick={onDelete}
      >
        ×
      </button>
    </div>
  );
}

function SidebarStrip({
  sections,
  isActive,
  tabsOf,
  dispatch,
  onToggleCollapse,
  onNewTab,
  onTogglePicker,
  onOpenSettings,
}: Readonly<{
  sections: Section[];
  isActive: (id: string) => boolean;
  tabsOf: (sectionId: string | null) => Tab[];
  dispatch: Dispatch<Action>;
  onToggleCollapse: () => void;
  onNewTab: () => void;
  onTogglePicker: (anchor: HTMLElement) => void;
  onOpenSettings: () => void;
}>) {
  const groups = [
    { key: "ungrouped", tabs: tabsOf(null) },
    ...sections
      .filter((section) => !section.collapsed)
      .map((section) => ({ key: section.id, tabs: tabsOf(section.id) })),
  ].filter((group) => group.tabs.length > 0);
  const renderTile = (tab: Tab) => {
    const signal = tabSignal(tab);
    return (
      <div
        key={tab.id}
        className={isActive(tab.id) ? "strip-item active" : "strip-item"}
        style={{ "--tab-color": tab.color } as CSSProperties}
      >
        <button
          type="button"
          className="strip-tile"
          aria-label={displayTitle(tab)}
          title={displayTitle(tab)}
          onClick={() => dispatch({ type: "activate", id: tab.id })}
        >
          {TERMINAL_ICON}
          {signal.kind !== "running" && signal.kind !== "idle" && (
            <span className={classes("strip-badge", signal.kind, tab.attention === true && "attention")} title={signal.title} />
          )}
        </button>
      </div>
    );
  };

  return (
    <>
      <div className="strip-head">
        <button type="button" className="ib ib-24" aria-label="Expand sidebar" title="Expand sidebar" onClick={onToggleCollapse}>
          »
        </button>
        <button
          type="button"
          className="ib ib-24"
          aria-label="New tab"
          title="New tab"
          onClick={onNewTab}
          onContextMenu={(event) => {
            event.preventDefault();
            onTogglePicker(event.currentTarget);
          }}
        >
          {PLUS_ICON}
        </button>
        <button type="button" className="ib ib-24" aria-label="Settings" title="Settings (Ctrl+,)" onClick={onOpenSettings}>
          ⚙
        </button>
      </div>
      <div className="divider strip-divider" />
      <div className="strip-tiles">
        {groups.map((group, index) => (
          <Fragment key={group.key}>
            {index > 0 && <div className="divider strip-divider" />}
            {group.tabs.map(renderTile)}
          </Fragment>
        ))}
      </div>
    </>
  );
}

/**
 * Tab sidebar: header with new section/tab buttons, ungrouped tabs, then each section with its tabs.
 * Dragging a tab shows a drop line above or below the hovered row (or highlights a section header to append to it);
 * dragging a section header moves the whole section above or below another. Ctrl+click and Shift+click build a
 * multi-selection of tabs, closed together with Delete or from the tab menu; Esc or a plain click clears it.
 * When `collapsed`, shows an icon strip: expand and new tab buttons, then one `>_` tile per tab in its color,
 * grouped by section with dividers and hiding collapsed sections; `onToggleCollapse` switches between the two.
 * The new tab button opens `defaultProfile` (see `resolveProfile`); the gear button calls `onOpenSettings`, the history button `onOpenHistory`.
 */
export function Sidebar({
  state,
  profiles,
  dispatch,
  collapsed,
  defaultProfile,
  onToggleCollapse,
  onOpenSettings,
  onOpenHistory,
}: Readonly<{
  state: State;
  profiles: Profile[];
  dispatch: Dispatch<Action>;
  collapsed: boolean;
  defaultProfile: string | null;
  onToggleCollapse: () => void;
  onOpenSettings: () => void;
  onOpenHistory: () => void;
}>) {
  const [menu, setMenu] = useState<{ id: string; top: number } | null>(null);
  const [picker, setPicker] = useState<CSSProperties | null>(null);
  const [hint, setHint] = useState<DropHint>(null);
  const [selection, setSelection] = useState<{ ids: string[]; anchor: string | null }>({ ids: [], anchor: null });
  const [deletingSection, setDeletingSection] = useState<Section | null>(null);

  const showHint = (next: DropHint) => setHint((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
  const clearHint = () => setHint(null);
  const dropTab: DropTab = (event, beforeId, sectionId) => {
    if (isSectionDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    setHint(null);
    const id = event.dataTransfer.getData("text/plain");
    if (state.tabs.some((tab) => tab.id === id)) {
      dispatch({ type: "move", id, beforeId, sectionId });
    }
    restoreTitleFocus();
  };
  const allowTabDrop = (event: DragEvent, next: DropHint) => {
    if (isSectionDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    showHint(next);
  };
  const tabsOf = (sectionId: string | null) => state.tabs.filter((tab) => tab.sectionId === sectionId);
  const nextTabId = (tab: Tab) => {
    const siblings = tabsOf(tab.sectionId);
    return siblings[siblings.indexOf(tab) + 1]?.id ?? null;
  };
  const dropOnRow = (event: DragEvent, tab: Tab, edge: DropEdge) =>
    dropTab(event, edge === "before" ? tab.id : nextTabId(tab), tab.sectionId);
  const slotAt = (event: DragEvent) => {
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(".tab-row[data-tab-id]"), (row) => {
      const rect = row.getBoundingClientRect();
      return { id: row.dataset.tabId ?? "", top: rect.top, bottom: rect.bottom };
    });
    return nearestSlot(rows, event.clientY);
  };
  const dragOverSidebar = (event: DragEvent) => {
    if (isSectionDrag(event)) return;
    event.preventDefault();
    const slot = slotAt(event);
    if (slot !== null) showHint({ kind: "tab", ...slot });
  };
  const dropOnSidebar = (event: DragEvent) => {
    if (isSectionDrag(event)) return;
    const slot = slotAt(event);
    const tab = state.tabs.find((candidate) => candidate.id === slot?.id);
    if (slot === null || tab === undefined) {
      clearHint();
      debugLog("drag", "tab drop ignored: no visible row");
      return;
    }
    dropOnRow(event, tab, slot.edge);
  };
  const nextSectionId = (section: Section) => state.sections[state.sections.indexOf(section) + 1]?.id ?? null;
  const dragOverSection = (event: DragEvent, section: Section) => {
    if (!isSectionDrag(event)) return;
    event.preventDefault();
    showHint({ kind: "section", id: section.id, edge: edgeOf(event) });
  };
  const dropSection = (event: DragEvent, section: Section) => {
    if (!isSectionDrag(event)) return;
    event.preventDefault();
    setHint(null);
    const id = event.dataTransfer.getData(SECTION_MIME);
    dispatch({ type: "sectionMove", id, beforeId: edgeOf(event) === "before" ? section.id : nextSectionId(section) });
  };

  const selectedIds = selection.ids.filter((id) => state.tabs.some((tab) => tab.id === id));
  const shownIds = [null, ...state.sections.filter((section) => !section.collapsed).map((section) => section.id)].flatMap(
    (sectionId) => tabsOf(sectionId).map((tab) => tab.id),
  );
  const selectRange = (id: string) => {
    const anchor = selection.anchor ?? state.activeId ?? id;
    const ends = [shownIds.indexOf(anchor), shownIds.indexOf(id)];
    if (ends.includes(-1)) {
      setSelection({ ids: [id], anchor: id });
      return;
    }
    setSelection({ ids: shownIds.slice(Math.min(...ends), Math.max(...ends) + 1), anchor });
  };
  const toggleSelected = (id: string) => {
    const base = selectedIds.length > 0 || state.activeId === null ? selectedIds : [state.activeId];
    setSelection({ ids: base.includes(id) ? base.filter((other) => other !== id) : [...base, id], anchor: id });
  };
  const selectTab = (event: MouseEvent, id: string) => {
    if (event.shiftKey) {
      selectRange(id);
    } else if (event.ctrlKey || event.metaKey) {
      toggleSelected(id);
    } else {
      setSelection({ ids: [], anchor: id });
      dispatch({ type: "activate", id });
    }
  };
  const closeSelected = () => {
    selectedIds.forEach((id) => dispatch({ type: "close", id }));
    setSelection({ ids: [], anchor: null });
  };
  // An empty section goes at once; one holding tabs asks whether to close them or keep them outside any section.
  const deleteSection = (section: Section) => {
    if (tabsOf(section.id).length === 0) dispatch({ type: "sectionDelete", id: section.id });
    else setDeletingSection(section);
  };
  // Tabs that need a confirmation (unsaved text, Claude mid-turn) stay open until it, outside any section.
  const closeSectionTabs = (section: Section) => {
    tabsOf(section.id).forEach((tab) => dispatch({ type: "close", id: tab.id }));
    dispatch({ type: "sectionDelete", id: section.id });
    setDeletingSection(null);
  };
  const keepSectionTabs = (section: Section) => {
    dispatch({ type: "sectionDelete", id: section.id });
    setDeletingSection(null);
  };
  const onSidebarKey = (event: KeyboardEvent) => {
    if (selectedIds.length === 0 || event.target instanceof HTMLInputElement) return;
    if (event.key === "Delete") {
      event.preventDefault();
      closeSelected();
    } else if (event.key === "Escape") {
      setSelection({ ids: [], anchor: null });
    }
  };
  const shownGroup = groupOf(state, state.activeId);
  const isActive = (id: string) =>
    id === state.activeId ||
    (shownGroup !== undefined && shownGroup.maximized !== state.activeId && leaves(shownGroup.layout).includes(id));
  const renderRows = (tabs: Tab[]) =>
    tabs.map((tab) => (
      <TabRow
        key={tab.id}
        tab={tab}
        active={isActive(tab.id)}
        selected={selectedIds.includes(tab.id)}
        grouped={groupOf(state, tab.id) !== undefined}
        renaming={tab.id === state.renamingId}
        dropEdge={hint?.kind === "tab" && hint.id === tab.id ? hint.edge : null}
        dispatch={dispatch}
        onSelect={(event) => selectTab(event, tab.id)}
        onDragOver={(event) => allowTabDrop(event, { kind: "tab", id: tab.id, edge: edgeOf(event) })}
        onDrop={(event) => dropOnRow(event, tab, edgeOf(event))}
        onDragEnd={clearHint}
        onOpenMenu={(top) => setMenu({ id: tab.id, top })}
      />
    ));
  const addTab = (profile: Profile) => {
    dispatch({ type: "add", profile: profile[0], title: profile[1] });
    setPicker(null);
  };
  const addFirstTab = () => {
    const p = resolveProfile(profiles, defaultProfile);
    if (p !== undefined) addTab(p);
  };
  const pickerAt = (anchor: HTMLElement): CSSProperties => {
    const rect = anchor.getBoundingClientRect();
    return { top: rect.bottom + 4 };
  };
  const togglePicker = (anchor: HTMLElement) => setPicker(picker === null ? pickerAt(anchor) : null);
  const closeMenu = () => setMenu(null);
  const menuTab = state.tabs.find((tab) => tab.id === menu?.id);
  const menuSelection = menuTab !== undefined && selectedIds.length > 1 && selectedIds.includes(menuTab.id);
  const ungrouped = tabsOf(null);
  const firstSection = state.sections.at(0);
  const aboveFirstSection: DropHint = firstSection === undefined ? null : { kind: "section", id: firstSection.id, edge: "before" };
  const profilePicker = picker !== null && (
    <div className="profile-picker" style={picker}>
      {profiles.map((profile) => (
        <button key={profile[0]} type="button" className="mi" onClick={() => addTab(profile)}>
          {profile[1]}
        </button>
      ))}
    </div>
  );

  if (collapsed) {
    return (
      <aside className="sidebar collapsed">
        <SidebarStrip
          sections={state.sections}
          isActive={isActive}
          tabsOf={tabsOf}
          dispatch={dispatch}
          onToggleCollapse={onToggleCollapse}
          onNewTab={addFirstTab}
          onTogglePicker={togglePicker}
          onOpenSettings={onOpenSettings}
        />
        {profilePicker}
      </aside>
    );
  }

  return (
    <aside
      className="sidebar"
      onKeyDown={onSidebarKey}
      onDragOver={dragOverSidebar}
      onDrop={dropOnSidebar}
      onDragLeave={(event) => {
        const related = event.relatedTarget;
        if (!(related instanceof Node) || !event.currentTarget.contains(related)) clearHint();
      }}
    >
      <div className="sidebar-header">
        <button
          type="button"
          className="ib ib-24"
          aria-label="Collapse sidebar"
          title="Collapse sidebar"
          onClick={onToggleCollapse}
        >
          «
        </button>
        <button
          type="button"
          className="ib ib-24"
          aria-label="Session history"
          title="Session history (Ctrl+Shift+H)"
          onClick={onOpenHistory}
        >
          ↺
        </button>
        <button
          type="button"
          className="ib ib-24"
          aria-label="New section"
          title="New section"
          onClick={() => dispatch({ type: "sectionAdd" })}
        >
          {SECTION_ICON}
        </button>
        <button
          type="button"
          className="ib ib-24"
          aria-label="New tab"
          title="New tab"
          onClick={addFirstTab}
          onContextMenu={(event) => {
            event.preventDefault();
            togglePicker(event.currentTarget);
          }}
        >
          {PLUS_ICON}
        </button>
        <button
          type="button"
          className="ib ib-24"
          aria-label="Choose profile"
          title="Choose profile"
          onClick={(event) => togglePicker(event.currentTarget)}
        >
          ▾
        </button>
        <button type="button" className="ib ib-24" aria-label="Settings" title="Settings (Ctrl+,)" onClick={onOpenSettings}>
          ⚙
        </button>
      </div>
      {profilePicker}
      <div
        style={{ minHeight: 8 }}
        onDragOver={ungrouped.length === 0 ? (event) => allowTabDrop(event, aboveFirstSection) : undefined}
        onDrop={ungrouped.length === 0 ? (event) => dropTab(event, null, null) : undefined}
      >
        {renderRows(ungrouped)}
      </div>
      {state.sections.map((section) => {
        const tabs = tabsOf(section.id);
        const into = { kind: "into", id: section.id } as const;
        const blockEdge = hint?.kind === "section" && hint.id === section.id ? hint.edge : null;
        return (
          <div
            key={section.id}
            className={classes("section-block", blockEdge !== null && `drop-${blockEdge}`)}
            onDragOver={(event) => dragOverSection(event, section)}
            onDrop={(event) => dropSection(event, section)}
          >
            <SectionHeader
              section={section}
              dropInto={hint?.kind === "into" && hint.id === section.id}
              attention={section.collapsed && tabs.some((tab) => tab.attention === true)}
              dispatch={dispatch}
              onDropTab={dropTab}
              onTabDragOver={(event) => allowTabDrop(event, into)}
              onDragEnd={clearHint}
              onDelete={() => deleteSection(section)}
            />
            {!section.collapsed && tabs.length > 0 && renderRows(tabs)}
            {!section.collapsed && tabs.length === 0 && (
              <div
                className="drop-placeholder"
                onDragOver={(event) => allowTabDrop(event, into)}
                onDrop={(event) => dropTab(event, null, section.id)}
              >
                Drop tabs here
              </div>
            )}
          </div>
        );
      })}
      <button type="button" className="mi new-section" onClick={() => dispatch({ type: "sectionAdd" })}>
        {PLUS_ICON}
        New section
      </button>
      {menu !== null && menuTab !== undefined && (
        <TabMenu
          key={menuTab.id}
          tab={menuTab}
          state={state}
          top={menu.top}
          dispatch={dispatch}
          selectedCount={menuSelection ? selectedIds.length : undefined}
          onCloseSelected={closeSelected}
          onClose={closeMenu}
        />
      )}
      {deletingSection !== null &&
        createPortal(
          <CloseDialog
            message={`Delete section "${deletingSection.name}"? It holds ${tabsOf(deletingSection.id).length} terminal(s). Close them too, or keep them at the top, outside any section?`}
            confirmLabel="Close terminals"
            onCancel={() => setDeletingSection(null)}
            onConfirm={() => closeSectionTabs(deletingSection)}
            saveLabel="Keep terminals"
            onSave={() => keepSectionTabs(deletingSection)}
          />,
          document.body,
        )}
    </aside>
  );
}
