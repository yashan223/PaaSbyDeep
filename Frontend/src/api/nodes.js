import client from './client';

export const getNodes = () => client.get('/nodes').then((r) => r.data);

export const createNode = (data) => client.post('/nodes', data).then((r) => r.data);

export const updateNode = (id, data) => client.put(`/nodes/${id}`, data).then((r) => r.data);

export const probeNode = (id) => client.post(`/nodes/${id}/probe`).then((r) => r.data);

export const deleteNode = (id) => client.delete(`/nodes/${id}`).then((r) => r.data);
