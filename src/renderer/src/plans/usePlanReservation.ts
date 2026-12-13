import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import { useWorkbench } from '../core/WorkbenchContext'
import { PlanReservation } from './mounted-plans'

export function usePlanReservation(identity: string) {
  const { planPreparation } = useWorkbench()
  const seat = useMemo(() => new PlanReservation(planPreparation.mounted), [planPreparation, identity])
  const paused = useSyncExternalStore(seat.subscribe, seat.isPaused)
  useLayoutEffect(() => seat.release, [seat])
  return { seat, paused }
}
