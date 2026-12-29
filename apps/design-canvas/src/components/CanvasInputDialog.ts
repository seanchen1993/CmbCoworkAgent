import { defineComponent, h, nextTick, reactive, ref, watch, type PropType } from "vue"

export type CanvasInputDialogField = {
  key: string
  label: string
  value?: string
  type?: "text" | "number"
  placeholder?: string
}

export const CanvasInputDialog = defineComponent({
  name: "CanvasInputDialog",
  props: {
    open: Boolean,
    title: { type: String, required: true },
    fields: { type: Array as PropType<CanvasInputDialogField[]>, required: true },
    onSubmit: { type: Function as PropType<(values: Record<string, string>) => string | boolean | void>, required: true },
    onCancel: { type: Function as PropType<() => void>, required: true }
  },
  setup(props) {
    const values = reactive<Record<string, string>>({})
    const error = ref("")
    const firstInput = ref<HTMLInputElement | null>(null)
    watch(() => props.open, (open) => {
      if (!open) return
      error.value = ""
      for (const key of Object.keys(values)) delete values[key]
      for (const field of props.fields) values[field.key] = field.value ?? ""
      void nextTick(() => firstInput.value?.focus())
    }, { immediate: true })
    const submit = (event: Event) => {
      event.preventDefault()
      const result = props.onSubmit({ ...values })
      if (typeof result === "string") error.value = result
      else if (result !== false) props.onCancel()
    }
    return () => props.open ? h("div", { class: "canvas-input-dialog-backdrop", onPointerdown: (event: PointerEvent) => { if (event.target === event.currentTarget) props.onCancel() } }, [
      h("form", { class: "canvas-input-dialog", role: "dialog", "aria-modal": "true", "aria-label": props.title, onSubmit: submit }, [
        h("h3", props.title),
        ...props.fields.map((field, index) => h("label", { key: field.key }, [field.label, h("input", { ref: index === 0 ? firstInput : undefined, type: field.type ?? "text", value: values[field.key] ?? "", placeholder: field.placeholder, onInput: (event: Event) => { values[field.key] = (event.target as HTMLInputElement).value } })])),
        error.value ? h("p", { class: "canvas-input-dialog-error", role: "alert" }, error.value) : null,
        h("div", { class: "canvas-input-dialog-actions" }, [
          h("button", { type: "button", onClick: props.onCancel }, "取消"),
          h("button", { type: "submit", class: "primary" }, "确定")
        ])
      ])
    ]) : null
  }
})
