import { createRouter, createWebHashHistory, type RouteRecordRaw } from 'vue-router';

/**
 * Hash history, not HTML5 history: the dashboard is served by `vite preview` or a static
 * directory with no server-side rewrite, and a deep link under history mode would 404.
 */
const routes: RouteRecordRaw[] = [
  { path: '/', redirect: '/tasks' },
  {
    path: '/tasks',
    name: 'tasks',
    component: () => import('./views/TasksView.vue'),
  },
  {
    path: '/tasks/:id',
    name: 'task',
    component: () => import('./views/TaskDetailView.vue'),
    props: true,
  },
  {
    path: '/approvals',
    name: 'approvals',
    component: () => import('./views/ApprovalsView.vue'),
  },
  {
    path: '/repos',
    name: 'repos',
    component: () => import('./views/ReposView.vue'),
  },
];

export const router = createRouter({
  history: createWebHashHistory(),
  routes,
});
