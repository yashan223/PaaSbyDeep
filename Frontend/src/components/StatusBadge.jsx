function StatusBadge({ status }) {
  const normalized = (status || 'unknown').toLowerCase();

  const labels = {
    running: 'Running',
    online: 'Online',
    stopped: 'Stopped',
    offline: 'Offline',
    draining: 'Draining',
    deploying: 'Deploying',
    cancelled: 'Cancelled',
    error: 'Error',
    failed: 'Error',
    unknown: 'Unknown',
    building: 'Building',
    pending: 'Pending',
    success: 'Success',
  };

  const label = labels[normalized] || status;

  return (
    <span className={`status-badge status-badge--${normalized}`}>
      <span className={`status-dot${normalized === 'deploying' || normalized === 'building' ? ' status-dot--pulse' : ''}`} />
      {label}
    </span>
  );
}

export default StatusBadge;
