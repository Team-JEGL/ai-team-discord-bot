import type { CezarHttp } from '../../cezar/client.js';
import { projectsResponseSchema, type Project } from './contract.js';

/** `GET /projects`, cached briefly (names and repo URLs change rarely). Never exposes `root`. */
export class ProjectDirectory {
  private cache: { at: number; projects: Project[] } | undefined;

  constructor(
    private readonly http: CezarHttp,
    private readonly now: () => Date,
    private readonly ttlMs = 5 * 60_000,
  ) {}

  async list(fresh = false): Promise<Project[]> {
    const t = this.now().getTime();
    if (!fresh && this.cache && t - this.cache.at < this.ttlMs) return this.cache.projects;
    const res = await this.http.get('/projects', projectsResponseSchema);
    this.cache = { at: t, projects: res.projects };
    return res.projects;
  }

  cached(id: string): Project | undefined {
    return this.cache?.projects.find((p) => p.id === id);
  }

  /** Best effort: undefined when Cezar cannot be read. */
  async find(id: string): Promise<Project | undefined> {
    try {
      return (await this.list()).find((p) => p.id === id);
    } catch {
      return undefined;
    }
  }
}
