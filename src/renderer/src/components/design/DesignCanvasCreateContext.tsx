/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react"

export type DesignCanvasCreateScope = "draft" | "group" | "standalone"

export interface DesignCanvasCreateRegistration {
  create: (scope: DesignCanvasCreateScope) => void | Promise<void>
  busy: boolean
  disabled: boolean
}

type RegisteredCanvasCreateAction = DesignCanvasCreateRegistration & { token: object }

interface DesignCanvasCreateContextValue {
  registration: DesignCanvasCreateRegistration | null
  register: (registration: DesignCanvasCreateRegistration) => {
    update: (patch: Partial<DesignCanvasCreateRegistration>) => void
    unregister: () => void
  }
}

const DesignCanvasCreateContext = createContext<DesignCanvasCreateContextValue | null>(null)

export function DesignCanvasCreateProvider({ children }: { children: ReactNode }) {
  const [registration, setRegistration] = useState<RegisteredCanvasCreateAction | null>(null)
  const register = useCallback((next: DesignCanvasCreateRegistration) => {
    const token = {}
    const withToken: RegisteredCanvasCreateAction = { ...next, token }
    setRegistration(withToken)
    return {
      update: (patch: Partial<DesignCanvasCreateRegistration>) =>
        setRegistration((current) =>
          current && current.token === token ? { ...current, ...patch } : current
        ),
      unregister: () => setRegistration((current) => (current?.token === token ? null : current))
    }
  }, [])
  const value = useMemo(() => ({ registration, register }), [registration, register])
  return (
    <DesignCanvasCreateContext.Provider value={value}>
      {children}
    </DesignCanvasCreateContext.Provider>
  )
}

export function useDesignCanvasCreateAction(): DesignCanvasCreateContextValue {
  const context = useContext(DesignCanvasCreateContext)
  if (!context) throw new Error("DesignCanvasCreateProvider is missing")
  return context
}
