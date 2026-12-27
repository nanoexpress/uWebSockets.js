/* @bull-board/express over queues in memory: its page (ejs), its assets, the API that lists, adds, retries and pauses, its errors, a login in front */
const { createBullBoard } = require('@bull-board/api');
const { BaseAdapter } = require('@bull-board/api/dist/queueAdapters/base.js');
const { ExpressAdapter } = require('@bull-board/express');
const basicAuth = require('express-basic-auth');
const express = require('express');

/* What a queue of Bull or BullMQ answers the board, without Redis */
class MemoryQueue extends BaseAdapter {
    constructor(name, jobs, options) {
        super('bullmq', options);
        this.name = name;
        this.jobs = jobs;
        this.paused = false;
    }

    getName() {
        return this.name;
    }

    getStatuses() {
        return ['latest', 'active', 'waiting', 'completed', 'failed'];
    }

    getJobStatuses() {
        return ['active', 'waiting', 'completed', 'failed'];
    }

    wrap(job) {
        return job && {
            id: job.id, data: job.data, name: job.name, opts: {},
            toJSON: () => ({ ...job, timestamp: 1, opts: {}, attemptsMade: 1, stacktrace: job.status === 'failed' ? ['Error: no'] : [] }),
            getState: async () => job.status,
            retry: async () => Object.assign(job, { status: 'waiting' }),
            remove: async () => this.jobs.splice(this.jobs.indexOf(job), 1),
        };
    }

    async getJob(id) {
        return this.wrap(this.jobs.find((job) => job.id === id));
    }

    async getJobs(statuses) {
        return this.jobs.filter((job) => statuses.includes(job.status)).map((job) => this.wrap(job));
    }

    async getJobCounts() {
        const counts = { active: 0, waiting: 0, completed: 0, failed: 0 };
        for (const job of this.jobs) counts[job.status]++;
        return counts;
    }

    async getJobLogs(id) {
        if (id === '3') throw new Error('logs are gone');
        return ['line 1', 'line 2'];
    }

    async addJob(name, data) {
        const job = { id: String(this.jobs.length + 1), name, data, status: 'waiting' };
        this.jobs.push(job);
        return this.wrap(job);
    }

    async isPaused() {
        return this.paused;
    }

    async pause() {
        this.paused = true;
    }

    async resume() {
        this.paused = false;
    }

    async clean(status) {
        this.jobs = this.jobs.filter((job) => job.status !== status);
    }

    async getGlobalConcurrency() {
        return null;
    }

    async getJobSchedulersCount() {
        return 0;
    }

    async getRedisInfo() {
        return 'redis_version:7.0.0\r\nused_memory:1\r\nmaxmemory:2\r\ntcp_port:6379\r\nredis_mode:standalone\r\nos:none\r\nuptime_in_seconds:1\r\nconnected_clients:1\r\nblocked_clients:0\r\nmem_fragmentation_ratio:1\r\n';
    }
}

module.exports = async (t) => {
    t.captureConsole();
    const jobs = [{ id: '1', name: 'mail', data: { to: 'a@b.test' }, status: 'waiting' }, { id: '2', name: 'mail', data: { to: 'c@d.test' }, status: 'failed', failedReason: 'no' }, { id: '3', name: 'report', data: {}, status: 'completed' }];
    const serverAdapter = new ExpressAdapter();
    serverAdapter.setBasePath('/admin/queues');
    createBullBoard({ queues: [new MemoryQueue('mails', jobs), new MemoryQueue('reports', [], { readOnlyMode: true, description: 'read only' })], serverAdapter, options: { uiConfig: { boardTitle: 'Queues' } } });
    const app = express();
    app.use('/admin/queues', basicAuth({ users: { admin: 'secret' }, challenge: true }), serverAdapter.getRouter());
    app.get('/', (req, res) => res.send('home'));
    await t.listen(app);
    const login = { Authorization: 'Basic ' + Buffer.from('admin:secret').toString('base64') };
    const send = (method, path, body) => t.request({
        method,
        path: `/admin/queues${path}`,
        headers: { ...login, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    await t.request({ path: '/admin/queues' });
    for (const path of ['', '/queue/mails', '/api/queues?activeQueue=mails&status=latest&page=1&jobsPerPage=10', '/api/queues/mails/2', '/api/queues/mails/1/logs', '/api/queues/mails/3/logs',
        '/api/queues/mails/99', '/api/queues/none/1', '/static/none.js']) await send('GET', path);
    await send('POST', '/api/queues/mails/add', { name: 'mail', data: { to: 'new' } });
        await send('PUT', '/api/queues/mails/2/retry');
    await send('PUT', '/api/queues/mails/pause');
    await send('PUT', '/api/queues/reports/pause');
    await send('PUT', '/api/queues/mails/1/clean');
    await send('GET', '/api/queues?activeQueue=mails&status=waiting&page=1&jobsPerPage=1');
    await t.request({ path: '/' });
};
