import type { FeatureModule } from '../types.js';
import { managerModule } from './manager.js';
import { questionsModule } from './questions.js';

/** #manager chat with the existing Cezar manager, and #questions answering. */
export const communicationModules: FeatureModule[] = [managerModule, questionsModule];
