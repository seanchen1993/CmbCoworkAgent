import { defineComponent, h, onScopeDispose, ref, type PropType } from "vue"
import type { createOpenPencilAdapter } from "../../openpencil-adapter"
import { createScrubTransaction } from "./inspector-edit"
import { formatNumber, parseInspectorNumber } from "./inspector-format"

export const InspectorInput = defineComponent({
  props: {
    adapter: { type: Object as PropType<ReturnType<typeof createOpenPencilAdapter>>, required: true },
    nodeId: { type: String, required: true },
    label: { type: String, required: true },
    value: { type: Number, required: true },
    dataProperty: { type: String, required: true },
    field: { type: String, default: "value" },
    min: Number,
    max: Number,
    suffix: { type: String, default: "" },
    scrubScale: { type: Number, default: 1 },
    scrubbable: { type: Boolean, default: true },
    disabled: Boolean,
    onCommit: { type: Function as PropType<(value: number) => void>, required: true }
  },
  setup(props) {
    const draft = ref("")
    const focused = ref(false)
    let scrub: ReturnType<typeof createScrubTransaction> | undefined
    let activeCleanup: (() => void) | undefined
    const display = () => focused.value ? draft.value : `${formatNumber(props.value)}${props.suffix}`
    const commit = (event?: Event) => {
      const target = event?.target
      const raw = target instanceof HTMLInputElement ? target.value : draft.value
      const expression = props.suffix && raw.trim().endsWith(props.suffix) ? raw.trim().slice(0, -props.suffix.length) : raw
      const value = parseInspectorNumber(expression, { current: props.value, min: props.min, max: props.max })
      if (value !== undefined) props.onCommit(value)
      else draft.value = display()
      focused.value = false
    }
    const cancel = () => { focused.value = false; draft.value = display() }
    const pointerDown = (event: PointerEvent) => {
      if (props.disabled) return
      if (!props.scrubbable) return
      event.preventDefault()
      const field = props.field
      activeCleanup?.()
      scrub = createScrubTransaction({
        adapter: props.adapter,
        nodeId: props.nodeId,
        fields: { [field]: props.value * props.scrubScale },
        label: `调整${props.label}`,
        step: props.scrubScale * 0.5,
        min: props.min === undefined ? undefined : props.min * props.scrubScale,
        max: props.max === undefined ? undefined : props.max * props.scrubScale,
        onPreview: (next) => { draft.value = `${formatNumber((next[field] ?? props.value * props.scrubScale) / props.scrubScale)}${props.suffix}`; focused.value = true }
      })
      scrub.begin()
      const move = (moveEvent: PointerEvent) => scrub?.preview(moveEvent.clientX - event.clientX, moveEvent)
      const up = () => { cleanup(); scrub?.commit(); scrub = undefined }
      const cancelPointer = () => { cleanup(); scrub?.cancel(); scrub = undefined }
      const escape = (keyboard: KeyboardEvent) => { if (keyboard.key === "Escape") { keyboard.preventDefault(); cleanup(); scrub?.cancel(); scrub = undefined } }
      const cleanup = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", cancelPointer); window.removeEventListener("keydown", escape) }
      activeCleanup = cleanup
      window.addEventListener("pointermove", move)
      window.addEventListener("pointerup", up, { once: true })
      window.addEventListener("pointercancel", cancelPointer, { once: true })
      window.addEventListener("keydown", escape)
    }
    onScopeDispose(() => { activeCleanup?.(); activeCleanup = undefined; scrub?.cancel(); scrub = undefined })
    return () => h("label", { class: "inspector-inline-field" }, [
      h("span", { class: "inspector-scrub-label", onPointerdown: pointerDown }, props.label),
      h("input", {
        "data-property": props.dataProperty,
        type: "text", inputmode: "decimal", disabled: props.disabled,
        value: display(),
        onFocus: (event: FocusEvent) => { focused.value = true; draft.value = (event.target as HTMLInputElement).value.replace(props.suffix, "") },
        onInput: (event: Event) => { draft.value = (event.target as HTMLInputElement).value },
        onChange: commit,
        onBlur: () => { focused.value = false; draft.value = "" },
        onKeydown: (event: KeyboardEvent) => { if (event.key === "Enter") commit(event); else if (event.key === "Escape") { event.preventDefault(); cancel() } }
      })
    ])
  }
})
