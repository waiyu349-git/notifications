import React from 'react';

interface ErrorBoundaryProps {
  panelName: string;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Isolated panel error boundary so a failing API or widget never blocks
 * the rest of the application from rendering (partial rendering resilience).
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  handleRetry = () => {
    this.setState({ error: null });
  };

  render() {
    if (this.state.error) {
      return (
        <div role="alert" className="panel-error">
          <h3>{this.props.panelName} temporarily unavailable</h3>
          <p>{this.state.error.message}</p>
          <button type="button" className="btn btn-secondary" onClick={this.handleRetry}>
            Retry {this.props.panelName}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
