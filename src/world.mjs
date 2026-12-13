/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// 柳谷世界数据参考 llmud 的 rpg-dm-tools/game_data，沿用原有导出和存档 ID。
import { defaultWorld } from './worlds.mjs';

export const {
  id: worldId, startingRoom, rooms, npcs, seeds: playerSeeds,
  startRoomLabels, scenarios,
} = defaultWorld;

export const scenario = scenarios.wolf_attacks ?? Object.values(scenarios)[0];
export const opening = scenario.opening;
export const unlimitedScenario = scenarios.unlimited;

// 按存档里记的剧本 id 取；认不出来就回落到默认那个。
export function scenarioOf(id) {
  const sc = Object.hasOwn(scenarios, id) ? scenarios[id] : scenario;
  return { ...sc, opening: sc.opening ?? opening };
}
