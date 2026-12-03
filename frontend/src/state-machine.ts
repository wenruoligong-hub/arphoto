export type InteractionState = 'IDLE' | 'PHOTO_SELECTED' | 'GENERATING' | 'SCENE_READY' |
  'AR_INITIALIZING' | 'PREVIEW' | 'HOVER' | 'GRABBING' | 'DRAGGING' | 'RELEASING' |
  'EXPANDING' | 'WORLD_ANCHORED' | 'INTERACTING' | 'COLLAPSING' | 'TRACKING_LOST'

const arStates: InteractionState[] = ['PREVIEW', 'HOVER', 'GRABBING', 'DRAGGING', 'RELEASING',
  'EXPANDING', 'WORLD_ANCHORED', 'INTERACTING', 'COLLAPSING', 'TRACKING_LOST']
const transitions: Record<InteractionState, InteractionState[]> = {
  IDLE: ['PHOTO_SELECTED', 'SCENE_READY', 'GENERATING'],
  PHOTO_SELECTED: ['GENERATING', 'IDLE', 'SCENE_READY'],
  GENERATING: ['IDLE', 'SCENE_READY', 'PHOTO_SELECTED'],
  SCENE_READY: ['AR_INITIALIZING', 'PHOTO_SELECTED', 'GENERATING', 'IDLE'],
  AR_INITIALIZING: ['PREVIEW', 'TRACKING_LOST', 'SCENE_READY'],
  PREVIEW: ['HOVER', 'GRABBING', 'RELEASING'],
  HOVER: ['PREVIEW', 'GRABBING', 'RELEASING'],
  GRABBING: ['DRAGGING', 'RELEASING', 'PREVIEW'],
  DRAGGING: ['RELEASING', 'PREVIEW', 'WORLD_ANCHORED'],
  RELEASING: ['EXPANDING', 'WORLD_ANCHORED'],
  EXPANDING: ['WORLD_ANCHORED', 'COLLAPSING'],
  WORLD_ANCHORED: ['INTERACTING', 'COLLAPSING', 'GRABBING'],
  INTERACTING: ['WORLD_ANCHORED', 'COLLAPSING', 'GRABBING'],
  COLLAPSING: ['PREVIEW'],
  TRACKING_LOST: ['PREVIEW', 'WORLD_ANCHORED'],
}
for (const state of arStates) {
  transitions[state].push('SCENE_READY')
  if (state !== 'TRACKING_LOST') transitions[state].push('TRACKING_LOST')
  if (state !== 'PREVIEW') transitions[state].push('PREVIEW')
}

export class InteractionStateMachine {
  state: InteractionState = 'IDLE'
  history: { time: number; state: InteractionState }[] = []
  to(state: InteractionState, time = performance.now()) {
    if (state === this.state) return true
    if (!transitions[this.state].includes(state)) return false
    this.state = state
    if (this.history.length >= 48) this.history.shift()
    this.history.push({ time, state })
    return true
  }
}
