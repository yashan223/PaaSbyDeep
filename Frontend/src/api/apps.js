import client from './client';

export const getApps = () => client.get('/apps').then((r) => r.data);

export const getApp = (id) => client.get(`/apps/${id}`).then((r) => r.data);

export const createApp = (data) => client.post('/apps', data).then((r) => r.data);

export const updateApp = (id, data) => client.put(`/apps/${id}`, data).then((r) => r.data);

export const deleteApp = (id) => client.delete(`/apps/${id}`).then((r) => r.data);

export const deployApp = (id) => client.post(`/deploy/${id}/deploy`).then((r) => r.data);

export const cancelDeployment = (deploymentId) =>
  client.post(`/deploy/deployments/${deploymentId}/cancel`).then((r) => r.data);

export const getDeployQueue = () => client.get('/deploy/queue').then((r) => r.data);

export const runCronNow = (id) => client.post(`/deploy/${id}/run-now`).then((r) => r.data);

export const scaleApp = (id, replicas) =>
  client.post(`/apps/${id}/scale`, { replicas }).then((r) => r.data);

export const restartApp = (id) => client.post(`/deploy/${id}/restart`).then((r) => r.data);

export const stopApp = (id) => client.post(`/deploy/${id}/stop`).then((r) => r.data);

export const rollbackApp = (id, deploymentId) =>
  client.post(`/deploy/${id}/rollback`, { deploymentId }).then((r) => r.data);

export const getContainerStats = (id) =>
  client.get(`/deploy/${id}/container-stats`).then((r) => r.data);

export const getAppsStatsSummary = () =>
  client.get('/apps/stats/summary').then((r) => r.data);

export const getAppLogs = (id, deploymentId) =>
  client.get(`/deploy/${id}/logs`, deploymentId ? { params: { deploymentId } } : undefined).then((r) => r.data);

export const getContainerLogs = (id, tail = 300) =>
  client.get(`/deploy/${id}/container-logs`, { params: { tail } }).then((r) => r.data);

export const getRecentLogs = () => client.get('/deploy/recent-logs').then((r) => r.data);

export const getDeployments = (id) => client.get(`/deploy/${id}/deployments`).then((r) => r.data);

export const getAppPreviews = (id) => client.get(`/apps/${id}/previews`).then((r) => r.data);

export const createAppPreview = (id, payload) =>
  client.post(`/apps/${id}/previews`, payload).then((r) => r.data);

export const deleteAppPreview = (id, previewId) =>
  client.delete(`/apps/${id}/previews/${previewId}`).then((r) => r.data);
