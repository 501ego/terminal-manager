import { Fragment, useRef, useState, type CSSProperties, type Dispatch, type KeyboardEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { displayTitle, groupOf, sectionSignal, tabPaint, tabSignal, type Action, type Profile, type Section, type State, type Tab, type TabSignal } from "./tab-state";
import { SignalMark } from "./signal-mark";
import { Spark } from "./spark";
import { Icon } from "./icons";
import { TabRow } from "./tab-row";
import { useSidebarDrag, type PaneDrop } from "./sidebar-drag";
import { TabMenu } from "./tab-menu";
import { resolveProfile } from "./settings";
import { leaves } from "./pane-layout";
import { CloseDialog } from "./close-dialog";
import { useCtrlHint } from "./ctrl-hint";
import { useFocusBack } from "./focus-back";
import { folderName, useHome } from "./home-path";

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

function classes(...names: (string | false)[]): string {
  return names.filter(Boolean).join(" ");
}

function SectionHeader({
  section,
  dropInto,
  held,
  attention,
  hidden,
  dispatch,
  onDelete,
}: Readonly<{
  section: Section;
  /** Whether the dragged tab would go to the end of this collapsed section. */
  dropInto: boolean;
  /** Whether this section is the one being dragged. */
  held: boolean;
  /** Whether a tab hidden in this collapsed section waits for attention; the header blinks. */
  attention: boolean;
  /** The most urgent sign of the tabs this collapsed section hides, and how many they are; null when it is open. */
  hidden: { signal: TabSignal | null; count: number } | null;
  dispatch: Dispatch<Action>;
  onDelete: () => void;
}>) {
  const [editing, setEditing] = useState(false);
  useFocusBack(editing);

  const commit = (name: string) => {
    dispatch({ type: "sectionRename", id: section.id, name });
    setEditing(false);
  };

  return (
    <div
      className={classes("section-header", section.collapsed && "collapsed", dropInto && "drop-into", held && "held", attention && `attention ${hidden?.signal?.kind ?? ""}`)}
      data-section-head={section.id}
      data-slide={`section-${section.id}`}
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
          onFocus={(event) => event.currentTarget.select()}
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
      {hidden !== null && hidden.count > 0 && <span className="section-count">{hidden.count}</span>}
      {hidden !== null && hidden.signal !== null && <SignalMark signal={hidden.signal} />}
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
  numberOf,
  dispatch,
  onToggleCollapse,
  onNewTab,
  onTogglePicker,
  onOpenSettings,
}: Readonly<{
  sections: Section[];
  isActive: (id: string) => boolean;
  tabsOf: (sectionId: string | null) => Tab[];
  /** The digit that goes to a tab with Ctrl, shown while Ctrl is held; null for none. */
  numberOf: (id: string) => number | null;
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
        style={{ "--tab-color": tabPaint(tab.color) } as CSSProperties}
      >
        <button
          type="button"
          className="strip-tile"
          aria-label={displayTitle(tab)}
          title={displayTitle(tab)}
          onClick={() => dispatch({ type: "activate", id: tab.id })}
        >
          {numberOf(tab.id) ?? (tab.claudeActive === true ? <Spark working={signal.kind === "working"} /> : TERMINAL_ICON)}
          {signal.kind !== "running" && signal.kind !== "idle" && signal.kind !== "working" && (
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
          <Icon name="settings" />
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
 * Tabs and sections are dragged with the pointer (see `useSidebarDrag`): the list opens where the drop will land, and a
 * tab taken over the panes docks there (`panes`). Ctrl+click and Shift+click build a
 * multi-selection of tabs, closed together with Delete or from the tab menu; Esc or a plain click clears it.
 * When `collapsed`, shows an icon strip: expand and new tab buttons, then one `>_` tile per tab in its color,
 * grouped by section with dividers and hiding collapsed sections; `onToggleCollapse` switches between the two.
 * The new tab button opens `defaultProfile` (see `resolveProfile`); the gear button calls `onOpenSettings`, the history button `onOpenHistory`.
 */
export function Sidebar({
  state: saved,
  profiles,
  dispatch,
  collapsed,
  defaultProfile,
  details,
  order,
  panes,
  onToggleCollapse,
  onOpenSettings,
  onOpenHistory,
}: Readonly<{
  state: State;
  profiles: Profile[];
  dispatch: Dispatch<Action>;
  collapsed: boolean;
  defaultProfile: string | null;
  /** Whether each tab shows its folder and git branch under its title. */
  details: boolean;
  /** The tabs in the order Ctrl+1 to Ctrl+9 count them. */
  order: readonly string[];
  panes: PaneDrop;
  onToggleCollapse: () => void;
  onOpenSettings: () => void;
  onOpenHistory: () => void;
}>) {
  const rootRef = useRef<HTMLElement>(null);
  const home = useHome();
  const numbered = useCtrlHint();
  const detailOf = (tab: Tab): string => {
    if (tab.doc !== undefined) return "File";
    const folder = tab.cwd === null ? null : folderName(tab.cwd, home);
    const parts = [folder ?? profiles.find(([id]) => id === tab.profile)?.[1] ?? tab.profile, tab.branch];
    return parts.filter(Boolean).join(" · ");
  };
  const numberOf = (id: string): number | null => {
    const at = order.indexOf(id);
    return numbered && at >= 0 && at < 9 ? at + 1 : null;
  };
  // While something is dragged, `state` is the workspace as the drop would leave it.
  const { drag, shown: state, ghost, onPointerDown } = useSidebarDrag(rootRef, saved, dispatch, panes);
  const [menu, setMenu] = useState<{ id: string; top: number } | null>(null);
  const [picker, setPicker] = useState<CSSProperties | null>(null);
  const [selection, setSelection] = useState<{ ids: string[]; anchor: string | null }>({ ids: [], anchor: null });
  const [deletingSection, setDeletingSection] = useState<Section | null>(null);

  const tabsOf = (sectionId: string | null) => state.tabs.filter((tab) => tab.sectionId === sectionId);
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
        held={drag?.kind === "tab" && drag.id === tab.id}
        detail={details ? detailOf(tab) : null}
        number={numberOf(tab.id)}
        dispatch={dispatch}
        onSelect={(event) => selectTab(event, tab.id)}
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
  const into = drag?.kind === "tab" && drag.slot?.into === true ? drag.slot.sectionId : null;
  const draggedTab = drag?.kind === "tab" ? state.tabs.find((tab) => tab.id === drag.id) : undefined;
  const draggedSection = drag?.kind === "section" ? state.sections.find((section) => section.id === drag.id) : undefined;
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
          numberOf={numberOf}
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
    <aside ref={rootRef} className={classes("sidebar", details && "detailed", drag !== null && "dragging")} onKeyDown={onSidebarKey} onPointerDown={onPointerDown}>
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
          <Icon name="history" />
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
          <Icon name="settings" />
        </button>
      </div>
      {profilePicker}
      <div data-group="" style={{ minHeight: 8 }}>
        {renderRows(ungrouped)}
      </div>
      <div data-sections="" style={drag?.kind === "section" ? { paddingTop: drag.anchor, minHeight: drag.height - drag.anchor } : undefined}>
      {state.sections.map((saved) => {
        const section = drag?.kind === "section" ? { ...saved, collapsed: true } : saved;
        const tabs = tabsOf(section.id);
        return (
          <div key={section.id} className="section-block" data-group={section.id}>
            <SectionHeader
              section={section}
              dropInto={into === section.id}
              held={drag?.id === section.id && drag.kind === "section"}
              attention={section.collapsed && tabs.some((tab) => tab.attention === true)}
              hidden={section.collapsed ? { signal: sectionSignal(tabs), count: tabs.length } : null}
              dispatch={dispatch}
              onDelete={() => deleteSection(section)}
            />
            {!section.collapsed && tabs.length > 0 && renderRows(tabs)}
            {!section.collapsed && tabs.length === 0 && (
              <div className="drop-placeholder">Drop tabs here</div>
            )}
          </div>
        );
      })}
      </div>
      <button type="button" className="mi new-section" data-slide="new-section" onClick={() => dispatch({ type: "sectionAdd" })}>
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
      {drag !== null &&
        createPortal(
          <div
            ref={ghost}
            className={classes("drag-ghost", drag.kind)}
            style={{ "--tab-color": draggedTab === undefined ? "var(--accent)" : tabPaint(draggedTab.color), width: (rootRef.current?.clientWidth ?? 200) - 16 } as CSSProperties}
          >
            {draggedTab === undefined ? SECTION_ICON : TERMINAL_ICON}
            <span className="tab-title">{draggedTab === undefined ? draggedSection?.name : displayTitle(draggedTab)}</span>
          </div>,
          document.body,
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
