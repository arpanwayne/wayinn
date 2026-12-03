// Last line of defence: if a screen crashes, show a message with a way back instead of a blank white page.
import React from 'react';

export default class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) { console.error('Screen crashed:', error, info?.componentStack); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex min-h-screen items-center justify-center bg-ink-50 p-6">
        <div className="card max-w-md p-6 text-center">
          <h2 className="mb-2">Something went wrong on this screen</h2>
          <p className="mb-4 text-sm text-ink-600">Your data is safe. Reload the page to continue.</p>
          <div className="flex justify-center gap-2">
            <button className="btn-primary" onClick={() => window.location.reload()}>Reload</button>
            <button className="btn-secondary" onClick={() => { window.location.href = '/'; }}>Go to Front desk</button>
          </div>
        </div>
      </div>
    );
  }
}
