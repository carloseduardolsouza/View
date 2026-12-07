// Cornerstone tool wiring. Mouse map (RadiAnt-like): left = active tool, wheel = scroll, middle = pan, right = zoom.
import {
  AngleTool, annotation, addTool, ArrowAnnotateTool, CobbAngleTool, Enums as ToolEnums, EllipticalROITool, LabelTool,
  LengthTool, MagnifyTool, PanTool, PlanarFreehandROITool, RectangleROITool, StackScrollTool, ToolGroupManager,
  ReferenceLinesTool, WindowLevelTool, ZoomTool,
} from "@cornerstonejs/tools";
import type { StackView } from "./cornerstone-adapter";

export const TOOLS = {
  windowLevel: WindowLevelTool.toolName,
  zoom: ZoomTool.toolName,
  pan: PanTool.toolName,
  scroll: StackScrollTool.toolName,
  length: LengthTool.toolName,
  angle: AngleTool.toolName,
  cobb: CobbAngleTool.toolName,
  rect: RectangleROITool.toolName,
  ellipse: EllipticalROITool.toolName,
  freehand: PlanarFreehandROITool.toolName,
  arrow: ArrowAnnotateTool.toolName,
  label: LabelTool.toolName,
  magnify: MagnifyTool.toolName,
  pointer: "", // plain pointer: the left button does nothing
} as const;
export type ToolId = keyof typeof TOOLS;

const ANNOTATION_TOOLS: ToolId[] = ["length", "angle", "cobb", "rect", "ellipse", "freehand", "arrow", "label"];
const CLASSES = [WindowLevelTool, ZoomTool, PanTool, StackScrollTool, LengthTool, AngleTool, CobbAngleTool, RectangleROITool, EllipticalROITool, PlanarFreehandROITool, ArrowAnnotateTool, LabelTool, MagnifyTool];

let registered = false;
function registerTools() {
  if (registered) return;
  CLASSES.forEach((c) => addTool(c));
  addTool(ReferenceLinesTool);
  registered = true;
}

export type AskText = (initial: string) => Promise<string | null>;

export class ToolSession {
  private group: NonNullable<ReturnType<typeof ToolGroupManager.createToolGroup>>;
  private active: ToolId = "pointer";

  /** `askText` replaces the browser's prompt() for arrow/label annotations. */
  constructor(askText: AskText) {
    registerTools();
    const g = ToolGroupManager.createToolGroup(`view-${crypto.randomUUID()}`);
    if (!g) throw new Error("Não foi possível criar o grupo de ferramentas.");
    this.group = g;
    const text = {
      // new annotation: empty text makes Cornerstone discard it (Esc = null); editing: cancelling keeps the old text
      getTextCallback: (done: (t: string) => void) => { void askText("").then((t) => done(t ?? "")); },
      changeTextCallback: (data: { data?: { label?: string; text?: string } }, _e: unknown, done: (t: string) => void) => {
        void askText(data?.data?.label ?? data?.data?.text ?? "").then((t) => t && done(t));
      },
    };
    // an arrow is useful without text: Enter on an empty box keeps it (a blank label), only Esc discards it
    const arrowText = { ...text, getTextCallback: (done: (t: string) => void) => { void askText("").then((t) => done(t === null ? "" : t || " ")); } };
    for (const c of CLASSES) {
      // the 2nd argument IS the tool configuration (not wrapped in { configuration }): a wrapper silently keeps the default window.prompt()
      g.addTool(c.toolName, c === ArrowAnnotateTool ? arrowText : c === LabelTool ? text : undefined);
    }
    // the wheel is handled by StackView itself (it waits for unloaded slices instead of skipping them); the scroll tool only owns the left-drag mode
    g.setToolPassive(TOOLS.scroll);
    g.setToolActive(TOOLS.pan, { bindings: [{ mouseButton: ToolEnums.MouseBindings.Auxiliary }] });
    g.setToolActive(TOOLS.zoom, { bindings: [{ mouseButton: ToolEnums.MouseBindings.Secondary }] });
    this.setActive("pointer");
  }

  private refLines = false;
  /** Lines where the `source` viewport's plane cuts the other viewports (same frame of reference only). */
  setReferenceLines(on: boolean, source?: StackView) {
    const name = ReferenceLinesTool.toolName;
    if (!on || !source) {
      if (this.refLines) this.group.setToolDisabled(name);
      this.refLines = false;
      return;
    }
    if (!this.group.hasTool?.(name)) this.group.addTool(name, { sourceViewportId: source.viewportId });
    else this.group.setToolConfiguration(name, { sourceViewportId: source.viewportId });
    this.group.setToolEnabled(name);
    this.refLines = true;
  }

  addView(v: StackView) {
    this.group.addViewport(v.viewportId, v.engineId);
  }

  removeView(v: StackView) {
    this.group.removeViewports(v.engineId, v.viewportId);
  }

  setActive(id: ToolId) {
    const primary = { bindings: [{ mouseButton: ToolEnums.MouseBindings.Primary }] };
    // the previous primary tool must go passive/disabled so only one owns the left button
    const prev = TOOLS[this.active];
    if (this.active !== id) {
      if (ANNOTATION_TOOLS.includes(this.active)) this.group.setToolPassive(prev);
      else if (this.active === "windowLevel" || this.active === "magnify") this.group.setToolDisabled(prev);
      else if (this.active === "zoom" || this.active === "pan") {
        // setToolActive MERGES bindings: drop them all first, or pan/zoom keeps the left button under the next tool
        this.group.setToolPassive(prev, { removeAllBindings: true });
        this.group.setToolActive(prev, { bindings: [{ mouseButton: this.active === "pan" ? ToolEnums.MouseBindings.Auxiliary : ToolEnums.MouseBindings.Secondary }] });
      }
    }
    if (id === "scroll") {
      this.group.setToolActive(TOOLS.scroll, primary);
    } else {
      if (this.active === "scroll") this.group.setToolPassive(TOOLS.scroll);
      if (id !== "pointer") this.group.setToolActive(TOOLS[id], primary);
    }
    this.active = id;
  }

  dispose() {
    ToolGroupManager.destroyToolGroup(this.group.id);
  }
}

export { annotation, ToolEnums };
