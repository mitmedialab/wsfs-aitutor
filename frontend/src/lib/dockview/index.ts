import DockView from "./DockView.svelte";
import PaneView from "./PaneView.svelte";
import SplitView from "./SplitView.svelte";
import GridView from "./GridView.svelte";
import DefaultDockTab, {
  type Props as DefaultDockTabProps,
} from "./dock/DefaultDockTab.svelte";
import type {
  DockviewTheme,
  IDockviewHeaderActionsProps,
  IDockviewPanelHeaderProps,
  IWatermarkPanelProps,
} from "dockview";
import type {
  ITabContextMenuProps,
  ITabGroupChipProps,
  IGroupDragGhostProps,
  PanelComponentPropsByView,
  ViewKey,
  ComponentsConstraint,
  SnippetsConstraint,
  ModifiedProps,
  AdditionalAddPanelOptions,
  PanePanelHeaderConstraint,
  ExtractComponentsFromRenderables,
  ExtractSnippetsFromRenderables,
  AddedPanelByView,
  Renderables,
} from "./utils/index.js";
import { reactive } from "./utils/index.js";
import {
  createLayoutHistory,
  type LayoutHistory,
  type LayoutHistoryOptions,
} from "./history.svelte.js";
import themes, {
  type Theme,
  type ThemeSetting,
  themeOptions,
} from "./utils/themes.js";
import { Orientation } from "dockview";

export {
  DockView,
  PaneView,
  SplitView,
  GridView,
  Orientation,
  reactive,
  themes,
  themeOptions,
  DefaultDockTab,
  createLayoutHistory,
};

export type {
  AddedPanelByView,
  ViewKey,
  Theme,
  ThemeSetting,
  DockviewTheme,
  ITabContextMenuProps,
  ITabGroupChipProps,
  IGroupDragGhostProps,
  LayoutHistory,
  LayoutHistoryOptions,
  DefaultDockTabProps,
  Renderables,
};

export type PanelProps<
  T extends ViewKey,
  Options extends Record<string, any>
> = PanelComponentPropsByView<Options>[T];

export type AuxiliaryDockPanelProps = {
  watermark: IWatermarkPanelProps;
  tab: IDockviewPanelHeaderProps;
  headerAction: IDockviewHeaderActionsProps;
  tabGroupChip: ITabGroupChipProps;
  groupDragGhost: IGroupDragGhostProps;
  tabContextMenu: ITabContextMenuProps;
};

export type ViewProps<
  ViewType extends ViewKey,
  Renderables extends Record<
    string,
    | ComponentsConstraint<ViewType>[string]
    | SnippetsConstraint<ViewType>[string]
  >,
  Additional extends AdditionalAddPanelOptions<ViewType> = never
> = ModifiedProps<
  ViewType,
  keyof ExtractComponentsFromRenderables<ViewType, Renderables> extends never
    ? ComponentsConstraint<ViewType> & Record<never, never>
    : ExtractComponentsFromRenderables<ViewType, Renderables>,
  keyof ExtractSnippetsFromRenderables<ViewType, Renderables> extends never
    ? SnippetsConstraint<ViewType> & Record<never, never>
    : ExtractSnippetsFromRenderables<ViewType, Renderables>,
  Additional
>;

export type ViewAPI<
  ViewType extends ViewKey,
  Renderables extends Record<
    string,
    | ComponentsConstraint<ViewType>[string]
    | SnippetsConstraint<ViewType>[string]
  >,
  Additional extends AdditionalAddPanelOptions<ViewType> = ViewType extends "pane"
    ? { headers: PanePanelHeaderConstraint }
    : never
> = "api" extends keyof Parameters<
  Required<ViewProps<ViewType, Renderables, Additional>>["onReady"]
>[0]
  ? Parameters<
      Required<ViewProps<ViewType, Renderables, Additional>>["onReady"]
    >[0]["api"]
  : never;
