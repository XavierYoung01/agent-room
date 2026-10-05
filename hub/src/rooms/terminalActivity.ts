export type TerminalObservation = {
    tabId: string
    outputAt: number
    geometry: string
    screen: string
    observedAt?: number
}

type TerminalState = { outputAt: number; geometry: string; screen: string; meaningfulAt: number | null; suppressUntil: number }

// tmux window_activity also advances for terminal redraws caused by SIGWINCH.
// A new size establishes a baseline; it does not count as agent output.
export class TerminalActivityTracker {
    private readonly states = new Map<string, TerminalState>()

    needsScreen(tabId: string, outputAt: number, geometry: string): boolean {
        const state = this.states.get(tabId)
        return !state || state.outputAt !== outputAt || state.geometry !== geometry
    }

    observe(observation: TerminalObservation): number | null {
        const prior = this.states.get(observation.tabId)
        const now = observation.observedAt ?? Date.now()
        const resized = Boolean(prior && prior.geometry !== observation.geometry)
        const suppressUntil = resized ? now + 3_000 : prior?.suppressUntil ?? 0
        const meaningfulAt = prior && !resized && now >= suppressUntil && prior.screen !== observation.screen
            ? observation.outputAt * 1000
            : prior?.meaningfulAt ?? null
        this.states.set(observation.tabId, { outputAt: observation.outputAt, geometry: observation.geometry, screen: observation.screen, meaningfulAt, suppressUntil })
        return meaningfulAt
    }

    lastMeaningfulAt(tabId: string): number | null { return this.states.get(tabId)?.meaningfulAt ?? null }
}
