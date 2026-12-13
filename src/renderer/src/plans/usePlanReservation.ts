import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import { useWorkbench } from '../core/WorkbenchContext'
import { PlanReservation } from './mounted-plans'

export function usePlanReservation(identity: string, existing?: PlanReservation) {
  const { planPreparation } = useWorkbench()
  const seat = useMemo(() => existing ?? new PlanReservation(planPreparation.mounted), [planPreparation, identity, existing])
  const paused = useSyncExternalStore(seat.subscribe, seat.isPaused)
  useLayoutEffect(() => seat.release, [seat])
  return { seat, paused }
}
