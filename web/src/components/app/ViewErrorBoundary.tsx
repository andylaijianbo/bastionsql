import { Component, type ErrorInfo, type ReactNode } from "react";
import { NoticeBanner, Panel, btnSecondaryCls } from "../ui";

interface BoundaryProps {
  title: string;
  retryLabel: string;
  resetKey: string;
  children: ReactNode;
}

interface BoundaryState {
  err: Error | null;
}

export default class ViewErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { err: null };

  static getDerivedStateFromError(err: Error): BoundaryState {
    return { err };
  }

  componentDidUpdate(prevProps: BoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.err) {
      this.setState({ err: null });
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("BastionSQL view error:", error, info);
  }

  render() {
    if (this.state.err) {
      return (
        <Panel title={this.props.title}>
          <div className="space-y-3">
            <NoticeBanner kind="err" text={this.state.err.message} />
            <button type="button" onClick={() => this.setState({ err: null })} className={btnSecondaryCls}>
              {this.props.retryLabel}
            </button>
          </div>
        </Panel>
      );
    }
    return this.props.children;
  }
}
