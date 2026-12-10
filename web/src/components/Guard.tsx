import { Component, type ReactNode } from 'react';

/**
 * A panel that throws while rendering takes itself out, not the page. The
 * deck and the arc rail draw data other programs pushed; when one of them is
 * wrong the chat underneath still has to work. Retries when `resetKey` changes
 * (pass something that moves with the data).
 */
export class Guard extends Component<{ name: string; resetKey?: unknown; children: ReactNode }, { err: Error | null; key: unknown }> {
  state = { err: null as Error | null, key: this.props.resetKey };
  static getDerivedStateFromError(err: Error) { return { err }; }
  static getDerivedStateFromProps(p: { resetKey?: unknown }, s: { err: Error | null; key: unknown }) {
    return p.resetKey !== s.key ? { err: null, key: p.resetKey } : null;
  }
  componentDidCatch(err: Error) { console.error(`${this.props.name} failed to render`, err); }
  render() {
    if (!this.state.err) return this.props.children;
    return <div className="sub" role="alert" title={String(this.state.err.stack ?? this.state.err)}>{this.props.name} could not draw: {this.state.err.message}</div>;
  }
}
