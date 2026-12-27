import { useSyncExternalStore } from 'react';
import { onWebReach, webSilent } from '@/lib/pq/web-reach';

const onServer = () => false;
/** The web address of ftown does not answer. */
export const useWebSilent = () => useSyncExternalStore(onWebReach, webSilent, onServer);
