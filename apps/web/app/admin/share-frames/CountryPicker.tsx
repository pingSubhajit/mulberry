"use client"

import { X } from "lucide-react"
import { useId, useState, type KeyboardEvent } from "react"

import { fieldClass } from "../ui"
import type { ShareFrameCountry } from "./types"

/** The countries a frame is limited to, as chips; none means everywhere. */
export function CountryPicker({
  id,
  countries,
  value,
  onChange
}: Readonly<{ id?: string; countries: readonly ShareFrameCountry[]; value: readonly string[]; onChange: (codes: string[]) => void }>) {
  const listId = useId()
  const [query, setQuery] = useState("")
  const nameOf = (code: string) => countries.find((country) => country.code === code)?.name ?? code

  /** A typed code (IN) or name (India), ignoring case. */
  const match = (text: string): ShareFrameCountry | undefined => {
    const wanted = text.trim().toLowerCase()
    if (!wanted) return undefined
    return countries.find((country) => country.code.toLowerCase() === wanted || country.name.toLowerCase() === wanted)
  }

  const add = (text: string) => {
    const country = match(text)
    if (!country) return
    if (!value.includes(country.code)) onChange([...value, country.code].sort())
    setQuery("")
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault()
      add(query)
    } else if (event.key === "Backspace" && !query && value.length) {
      onChange(value.slice(0, -1))
    }
  }

  return (
    <div className="flex flex-col gap-2">
      {value.length ? (
        <ul className="flex flex-wrap gap-1.5">
          {value.map((code) => (
            <li
              key={code}
              className="inline-flex h-7 items-center gap-1 rounded-tag bg-admin-fill-2 pl-2.5 pr-1 text-[13px] text-admin-fg"
            >
              {nameOf(code)}
              <button
                type="button"
                aria-label={`Remove ${nameOf(code)}`}
                onClick={() => onChange(value.filter((item) => item !== code))}
                className="grid size-5 place-items-center rounded-full text-admin-muted hover:bg-admin-fill hover:text-admin-fg"
              >
                <X className="size-3" strokeWidth={2} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <input
        id={id}
        list={listId}
        value={query}
        placeholder={value.length ? "Add a country" : "Everywhere"}
        onChange={(event) => {
          // Picking a suggestion fills in its full name; add it straight away. Typing a name that
          // happens to be whole, as Niger on the way to Nigeria, waits for Enter.
          const next = event.target.value
          const native = event.nativeEvent
          const picked = !(native instanceof InputEvent) || native.inputType === "insertReplacementText"
          if (picked && countries.some((country) => country.name === next)) add(next)
          else setQuery(next)
        }}
        onKeyDown={onKeyDown}
        onBlur={() => add(query)}
        className={fieldClass}
      />
      <datalist id={listId}>
        {countries
          .filter((country) => !value.includes(country.code))
          .map((country) => (
            <option key={country.code} value={country.name} />
          ))}
      </datalist>
    </div>
  )
}
