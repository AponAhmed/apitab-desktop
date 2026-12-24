import type { ApiRequest, KeyValue, RequestScripts } from './request';

/** A nestable folder: holds sub-folders and requests. */
export interface CollectionFolder {
  id: string;
  name: string;
  folders: CollectionFolder[];
  requests: ApiRequest[];
  /** Run before/after every request inside this folder. */
  scripts?: RequestScripts;
}

/**
 * A named tree of folders and requests. The collection itself acts as the root
 * container (its `id` addresses the root level).
 */
export interface Collection {
  id: string;
  name: string;
  folders: CollectionFolder[];
  requests: ApiRequest[];
  /** Run before/after every request in the collection. */
  scripts?: RequestScripts;
  /** Variables available to every request in the collection; synced when it is shared. */
  variables?: KeyValue[];
  createdAt: number;
  updatedAt: number;
  /** Set when this collection is shared with a team; absent = local-only. */
  teamId?: string;
  /** The user id of whoever created this collection (from the team backend). Absent for local-only or pre-existing synced collections. */
  createdBy?: string;
  /** Set only on entries in collectionStore's local `deletedCollections` trash — when this collection was deleted. */
  deletedAt?: number;
}

/** Anything that holds folders + requests — a collection root or a folder. */
export type Container = Collection | CollectionFolder;

/** A soft-deleted collection the current user created — for the "Deleted collections" list in Settings → Account & Teams. */
export interface TrashedCollection {
  id: string;
  name: string;
  teamId: string;
  teamName: string;
  deletedAt: number;
}
