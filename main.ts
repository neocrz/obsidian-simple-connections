import { Plugin, ItemView, WorkspaceLeaf, TFile, requestUrl, Notice, setIcon, debounce } from 'obsidian';

// --- CONFIGURATION ---
const VIEW_TYPE = 'local-connections-view';
const OLLAMA_MODEL = 'qwen3-embedding:0.6b'; // Updated Model
const OLLAMA_URL = 'http://localhost:11434/api/embeddings';
const TARGET_FOLDER = 'Notes/'; // Only process files in this folder

// --- INTERFACES ---
interface FileData {
	vector: number[];
	mtime: number; // Modification time to track changes
}

interface VectorStore {
	[filePath: string]: FileData;
}

export default class LocalConnectionsPlugin extends Plugin {
	vectorData: VectorStore = {};
	view: ConnectionsView | null = null;
	statusBarItem: HTMLElement | null = null;
	
	// Queue System
	processingQueue: TFile[] = [];
	isProcessing = false;
	totalNotesInScope = 0; // Total files in "Notes" folder

	async onload() {
		// 1. Load Data
		const loadedData = await this.loadData();
		this.vectorData = loadedData || {};

		// 2. Setup UI (View & Status Bar)
		this.registerView(VIEW_TYPE, (leaf) => (this.view = new ConnectionsView(leaf, this)));
		this.addRibbonIcon('link', 'Open Local Connections', () => this.activateView());
		this.statusBarItem = this.addStatusBarItem();
		this.updateStatusBar("Idle");

		// 3. Register Events
		
		// Trigger processing on startup (after layout ready)
		this.app.workspace.onLayoutReady(() => {
			this.scanAndProcessVault();
		});

		// Listen for file changes
		this.registerEvent(this.app.vault.on('modify', (file) => {
			if (file instanceof TFile && file.extension === 'md') {
				this.handleFileChange(file);
			}
		}));

		// Listen for active leaf changes to update the sidebar view
		this.registerEvent(this.app.workspace.on('active-leaf-change', () => {
			if (this.view) this.view.update();
		}));

		// 4. Commands
		this.addCommand({
			id: 'force-reindex',
			name: 'Force Re-index "Notes" Folder',
			callback: () => {
				this.scanAndProcessVault(true); // True = force re-index
			}
		});
	}

	async onunload() {
		this.app.workspace.detachLeavesOfType(VIEW_TYPE);
	}

	// --- QUEUE & PROCESSING LOGIC ---

	async scanAndProcessVault(force = false) {
		const files = this.app.vault.getMarkdownFiles();
		
		// 1. Filter for "Notes/" directory
		const targetFiles = files.filter(f => f.path.startsWith(TARGET_FOLDER));
		this.totalNotesInScope = targetFiles.length;

		// 2. Identify files that need processing
		const filesToProcess: TFile[] = [];

		for (const file of targetFiles) {
			const stored = this.vectorData[file.path];
			
			// Condition: Not indexed OR File is newer than index OR Force flag
			if (!stored || stored.mtime < file.stat.mtime || force) {
				filesToProcess.push(file);
			}
		}

		if (filesToProcess.length === 0) {
			this.updateStatusBar(`All ${this.totalNotesInScope} notes up to date.`);
			return;
		}

		// 3. Add to queue and start
		this.processingQueue.push(...filesToProcess);
		new Notice(`Queueing ${filesToProcess.length} notes for embedding.`);
		this.processQueue();
	}

	handleFileChange(file: TFile) {
		// Only care about target folder
		if (!file.path.startsWith(TARGET_FOLDER)) return;

		// Add to queue if not already there
		if (!this.processingQueue.includes(file)) {
			this.processingQueue.push(file);
			this.processQueue();
		}
	}

	async processQueue() {
		if (this.isProcessing) return; // Prevent concurrent loops
		this.isProcessing = true;

		while (this.processingQueue.length > 0) {
			const file = this.processingQueue.shift();
			if (!file) continue;

			// UI Update: Show "Remaining / Total" and Current File
			const remaining = this.processingQueue.length + 1; // +1 includes current
			this.updateStatusBar(
				`Embedding: ${file.basename}`, 
				`Queue: ${remaining}/${this.totalNotesInScope}`
			);

			await this.generateEmbedding(file);
			
			// Optional: Small delay to let UI breathe
			await new Promise(r => setTimeout(r, 50)); 
		}

		this.isProcessing = false;
		this.updateStatusBar(`Idle. ${this.totalNotesInScope} tracked.`);
		if (this.view) this.view.update();
	}

	updateStatusBar(text: string, count: string = "") {
		if (this.statusBarItem) {
			// Format: "Info | Count"
			this.statusBarItem.setText(count ? `${text} | ${count}` : text);
		}
	}

	// --- OLLAMA API ---

	async generateEmbedding(file: TFile) {
		const content = await this.app.vault.read(file);
		
		// Clean content (remove markdown links/images to save tokens/noise)
		const cleanContent = content
			.replace(/!\[\[.*?\]\]/g, '') 
			.replace(/\[\[.*?\]\]/g, '')  
			.substring(0, 8000); 

		if (!cleanContent.trim()) return;

		try {
			const response = await requestUrl({
				url: OLLAMA_URL,
				method: 'POST',
				body: JSON.stringify({
					model: OLLAMA_MODEL,
					prompt: cleanContent
				})
			});

			const embedding = response.json.embedding;
			
			// Save structure: Vector + Modification Time
			this.vectorData[file.path] = {
				vector: embedding,
				mtime: file.stat.mtime
			};
			
			// Save to disk (debounced ideally, but direct here for safety)
			await this.saveData(this.vectorData);
			
		} catch (error) {
			console.error(`Failed to embed ${file.basename}:`, error);
			this.updateStatusBar("Error connecting to Ollama");
		}
	}

	// --- VIEW MANAGER ---
	async activateView() {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
		if (!leaf) {
			const rightLeaf = workspace.getRightLeaf(false);
			if (rightLeaf) {
				await rightLeaf.setViewState({ type: VIEW_TYPE, active: true });
			}
			leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
		}
		workspace.revealLeaf(leaf);
	}
}

// --- SIDEBAR VIEW (SIMILARITY SEARCH) ---
class ConnectionsView extends ItemView {
	plugin: LocalConnectionsPlugin;

	constructor(leaf: WorkspaceLeaf, plugin: LocalConnectionsPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType() { return VIEW_TYPE; }
	getDisplayText() { return 'Local Connections'; }
	getIcon() { return 'link'; }

	async onOpen() {
		this.update();
	}

	async update() {
		const container = this.contentEl;
		container.empty();
		
		container.createEl('h4', { text: 'Related Notes', cls: 'sc-header' });

		const activeFile = this.app.workspace.getActiveFile();
		if (!activeFile) {
			container.createEl('p', { text: 'Open a note to see connections.' });
			return;
		}

		// Only show connections for files in Notes/ or if they happen to be indexed
		const activeData = this.plugin.vectorData[activeFile.path];
		
		if (!activeData) {
			if (activeFile.path.startsWith(TARGET_FOLDER)) {
				container.createEl('p', { text: 'Note queued for embedding...' });
			} else {
				container.createEl('p', { text: 'Note is outside "Notes" folder.' });
			}
			return;
		}

		// Calculate Scores
		const scores: { path: string; score: number }[] = [];
		const activeVector = activeData.vector;

		for (const [path, data] of Object.entries(this.plugin.vectorData)) {
			if (path === activeFile.path) continue; 
			
			// Safeguard against old data format if user migrated
			const vector = Array.isArray(data) ? data : data.vector; 
			if (!vector) continue;

			const score = this.cosineSimilarity(activeVector, vector);
			if (score > 0.45) { 
				scores.push({ path, score });
			}
		}

		scores.sort((a, b) => b.score - a.score);
		const topResults = scores.slice(0, 10);

		if (topResults.length === 0) {
			container.createEl('p', { text: 'No strong connections found.' });
			return;
		}

		const list = container.createEl('div', { cls: 'sc-list' });
		
		for (const item of topResults) {
			const file = this.app.vault.getAbstractFileByPath(item.path);
			if (!file) continue;

			const row = list.createEl('div', { cls: 'sc-item' });
			const percent = Math.round(item.score * 100);
			
			const link = row.createEl('a', { 
				text: file.name.replace('.md', ''), 
				cls: 'sc-link' 
			});
			row.createEl('span', { text: `${percent}%`, cls: 'sc-score' });

			link.onclick = () => {
				this.app.workspace.openLinkText(item.path, '', false);
			};
		}
	}

	cosineSimilarity(vecA: number[], vecB: number[]) {
		let dot = 0;
		let normA = 0;
		let normB = 0;
		for (let i = 0; i < vecA.length; i++) {
			dot += vecA[i] * vecB[i];
			normA += vecA[i] * vecA[i];
			normB += vecB[i] * vecB[i];
		}
		return dot / (Math.sqrt(normA) * Math.sqrt(normB));
	}
}
