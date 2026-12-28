/**
 * AbstractStore — SSR-safe state over Nuxt `useState`.
 *
 * `BasicAbstractStore<T>` holds a `useState<T | null>` slot, an abstract `fetchData()`, and
 * `use()`/`refresh()`/`refreshIfNeeded()`/`clear()`. `*WithMetadata` adds a second slot (e.g. a
 * `loading` flag); `Modifiable*` adds `update()`. Each concrete store is a class instantiated by
 * a `useXxxStore()` factory. Prefer this over static `reactive()` stores — `useState` is shared
 * per-request on the server, static class fields are not. See docs/07-state-and-data.md.
 */
export abstract class BasicAbstractStore<T> {
	protected readonly options: BasicAbstractStore.Options;

	protected readonly state: Ref<T | null>;

	protected constructor(
		protected readonly storeKey: string,
		options?: BasicAbstractStore.InitOptions,
	) {
		this.options = {
			enableAutoFetchIfEmpty: false,
			...options,
		};

		this.state = useState<T | null>(this.storeKey, () => null);
	}

	/**
	 * Load the state: `null` when there is nothing to hold, `undefined` when that couldn't be found out
	 * (the API is down, say). `refresh()` keeps the current state then.
	 */
	protected abstract fetchData(): Promise<T | null | undefined>;

	protected useRaw(): Ref<T | null> {
		return this.state;
	}

	async use(): Promise<Readonly<Ref<T | null>>> {
		if (this.options.enableAutoFetchIfEmpty) {
			await this.refreshIfNeeded();
		}
		return this.useRaw();
	}

	async refresh() {
		const data = await this.fetchData();
		if (data !== undefined) this.useRaw().value = data;
	}

	async refreshIfNeeded() {
		const data = this.useRaw();
		if (!this.isValid(data)) {
			await this.refresh();
		}
	}

	async clear() {
		this.useRaw().value = null;
	}

	public isValid(data: Readonly<Ref<T | null>>): data is Ref<T> {
		return data.value !== null;
	}
}

export abstract class BasicAbstractStoreWithMetadata<T, MetaT> extends BasicAbstractStore<T> {
	declare protected readonly options: BasicAbstractStore.OptionsWithMetadata<MetaT>;

	protected readonly metadataState: Ref<MetaT>;

	protected constructor(
		storeKey: string,
		options: BasicAbstractStore.InitOptionsWithMetadata<MetaT>,
	) {
		super(storeKey, options);

		this.metadataState = useState<MetaT>(`${this.storeKey}_metadata`, () => options.defaultMetadata);
	}

	protected useMetadataRaw(): Ref<MetaT> {
		return this.metadataState;
	}

	async useMetadata(): Promise<Readonly<Ref<MetaT>>> {
		return this.useMetadataRaw();
	}

	override async clear() {
		await super.clear();
		this.useMetadataRaw().value = this.options.defaultMetadata;
	}
}

export abstract class ModifiableAbstractStore<T, UpdateT = T> extends BasicAbstractStore<T> {
	abstract update(updates: UpdateT): Promise<void>;
}

export abstract class ModifiableAbstractStoreWithMetadata<
	T,
	MetaT,
	UpdateT = T,
> extends BasicAbstractStoreWithMetadata<T, MetaT> {
	abstract update(updates: UpdateT): Promise<void>;

	abstract updateMetadata(updates: Partial<MetaT>): Promise<void>;
}

export namespace BasicAbstractStore {
	export interface Options {
		enableAutoFetchIfEmpty: boolean;
	}

	export type InitOptions = Partial<Options>;

	export interface OptionsWithMetadata<MetaT> extends Options {
		defaultMetadata: MetaT;
	}

	export type InitOptionsWithMetadata<MetaT> = InitOptions & OptionsWithMetadata<MetaT>;
}
