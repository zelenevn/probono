import { type ChangeEvent, useCallback, useId, useRef, useState } from 'react'
import { describedBy } from './Field'

// Form state shared by the lab and donor applications: values, errors shown after the first
// submit attempt, and props for each native control.

export function useApplicationForm<F extends Record<string, string>>(
  empty: F,
  validate: (form: F) => Partial<Record<keyof F, string>>,
  fieldOrder: readonly (keyof F & string)[],
) {
  const [form, setForm] = useState<F>(empty)
  const [attempted, setAttempted] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)
  const uid = useId()
  const id = useCallback((name: string) => `${uid}-${name}`, [uid])

  const errors = validate(form)
  const shown = (name: keyof F & string) => (attempted && errors[name] ? errors[name] : undefined)

  /** Props for a native control: id, value, change handler and ARIA state. `hinted` when its Field has a hint. */
  const control = (name: keyof F & string, hinted = false) => ({
    id: id(name),
    name,
    value: form[name],
    'aria-invalid': Boolean(shown(name)),
    'aria-describedby': describedBy(id(name), shown(name), hinted),
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setForm((f) => ({ ...f, [name]: e.target.value })),
  })

  /** Marks the form as attempted; focuses the first invalid field and returns false if any. */
  const check = () => {
    setAttempted(true)
    const firstInvalid = fieldOrder.find((name) => errors[name])
    if (!firstInvalid) return true
    formRef.current?.querySelector<HTMLElement>(`#${CSS.escape(id(firstInvalid))}`)?.focus()
    return false
  }

  return { form, setForm, errors, shown, control, check, formRef, id }
}
