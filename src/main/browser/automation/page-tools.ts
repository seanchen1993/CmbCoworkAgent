import { z } from "zod"

export const target = z
  .string()
  .min(1)
  .describe("Element reference from the latest snapshot or a unique selector")
export const element = z.string().optional().describe("Human-readable element description")
export const filename = z
  .string()
  .min(1)
  .optional()
  .describe("Save to a new file inside the current workspace")
const modifiers = z.array(z.enum(["Alt", "Control", "ControlOrMeta", "Meta", "Shift"])).optional()

export function action<N extends string, S extends z.ZodRawShape>(
  name: N,
  description: string,
  shape: S
) {
  const schema = z.object(shape).strict()
  const inputSchema = z.toJSONSchema(schema, { io: "input" })
  delete inputSchema.$schema
  return {
    name,
    description,
    inputSchema,
    parse: (args: unknown) => ({ name, args: schema.parse(args) })
  }
}

export const pageTools = [
  action("browser_click", "Click an element", {
    element,
    target,
    doubleClick: z.boolean().optional(),
    button: z.enum(["left", "right", "middle"]).optional(),
    modifiers
  }),
  action("browser_type", "Type text into an editable element", {
    element,
    target,
    text: z.string(),
    submit: z.boolean().optional(),
    slowly: z.boolean().optional()
  }),
  action("browser_hover", "Hover over an element", { element, target }),
  action("browser_drag", "Drag an element to a target", {
    startElement: element,
    startTarget: target,
    endElement: element,
    endTarget: target
  }),
  action("browser_select_option", "Select one or more options in a dropdown", {
    element,
    target,
    values: z.array(z.string())
  }),
  action("browser_fill_form", "Fill multiple fields", {
    fields: z.array(
      z.object({
        element,
        target,
        name: z.string(),
        type: z.enum(["textbox", "checkbox", "radio", "combobox", "slider"]),
        value: z.string()
      })
    )
  }),
  action("browser_press_key", "Press a key on the keyboard", { key: z.string() }),
  action("browser_wait_for", "Wait for text to appear or disappear, or a duration in seconds", {
    time: z.number().min(0).optional(),
    text: z.string().optional(),
    textGone: z.string().optional()
  }),
  action("browser_evaluate", "Evaluate a JavaScript function on the page or specified element", {
    element,
    target: target.optional(),
    function: z.string().describe("() => expression or (element) => expression"),
    filename
  })
]

export type PageToolAction = ReturnType<(typeof pageTools)[number]["parse"]>
