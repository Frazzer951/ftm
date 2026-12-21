/// The file being read for a workspace. The viewer is told to update far more often than a large file takes to load, so
/// a repeat for the same one must not start over.
export class CurrentLoad {
  private current: { ws: string; path: string } | null = null;

  is(ws: string, path: string): boolean {
    return this.current?.ws === ws && this.current.path === path;
  }

  start(ws: string, path: string) {
    this.current = { ws, path };
  }

  end() {
    this.current = null;
  }
}
