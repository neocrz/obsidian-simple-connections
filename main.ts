import { Plugin, ItemView, WorkspaceLeaf, TFile, requestUrl, Notice, setIcon, debounce } from 'obsidian';

// --- CONFIGURATION ---
const VIEW_TYPE = 'local-connections-view';
const OLLAMA_MODEL = 'qwen3-embedding:0.6b'; 
const OLLAMA_URL = 'http://localhost:11434/api/embeddings';
const TARGET_FOLDER = 'Notes/'; 

// --- INTERFACES ---
interface FileData {
	vector: number[];
	mtime: number; 
	skipped?: boolean;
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
	totalNotesInScope = 0; 

	async onload() {
		const loadedData = await this.loadData();
		this.vectorData = loadedData || {};

		this.registerView(VIEW_TYPE, (leaf) => (this.view = new ConnectionsView(leaf, this)));
		this.addRibbonIcon('link', 'Open Local Connections', () => this.activateView());
		this.statusBarItem = this.addStatusBarItem();
		this.updateStatusBar("Idle");

		this.app.workspace.onLayoutReady(() => {
			this.scanAndProcessVault();
		});

		this.registerEvent(this.app.vault.on('modify', (file) => {
			if (file instanceof TFile && file.extension === 'md') {
				this.handleFileChange(file);
			}
		}));

		this.registerEvent(this.app.workspace.on('active-leaf-change', () => {
			if (this.view) this.view.update();
		}));

		this.addCommand({
			id: 'force-reindex',
			name: 'Force Re-index "Notes" Folder',
			callback: () => {
				this.scanAndProcessVault(true); 
			}
		});
	}

	async onunload() {
		this.app.workspace.detachLeavesOfType(VIEW_TYPE);
	}

	// --- QUEUE & PROCESSING LOGIC ---

	async scanAndProcessVault(force = false) {
		const files = this.app.vault.getMarkdownFiles();
		const targetFiles = files.filter(f => f.path.startsWith(TARGET_FOLDER));
		this.totalNotesInScope = targetFiles.length;

		const filesToProcess: TFile[] = [];

		for (const file of targetFiles) {
			const stored = this.vectorData[file.path];
			
			// Process if:
			// 1. Not in DB
			// 2. OR File is newer than DB entry
			// 3. OR Forced
			if (!stored || stored.mtime < file.stat.mtime || force) {
				filesToProcess.push(file);
			}
		}

		if (filesToProcess.length === 0) {
			this.updateStatusBar(`All ${this.totalNotesInScope} notes up to date.`);
			return;
		}

		this.processingQueue.push(...filesToProcess);
		new Notice(`Queueing ${filesToProcess.length} notes for embedding.`);
		this.processQueue();
	}

	handleFileChange(file: TFile) {
		if (!file.path.startsWith(TARGET_FOLDER)) return;
		if (!this.processingQueue.includes(file)) {
			this.processingQueue.push(file);
			this.processQueue();
		}
	}

	async processQueue() {
		if (this.isProcessing) return; 
		this.isProcessing = true;

		while (this.processingQueue.length > 0) {
			const file = this.processingQueue.shift();
			if (!file) continue;

			const remaining = this.processingQueue.length + 1; 
			this.updateStatusBar(
				`Embedding: ${file.basename}`, 
				`Queue: ${remaining}`
			);

			await this.generateEmbedding(file);
			
			// Small delay to prevent UI freeze
			await new Promise(r => setTimeout(r, 20)); 
		}

		this.isProcessing = false;
		this.updateStatusBar(`Idle. ${this.totalNotesInScope} tracked.`);
		if (this.view) this.view.update();
	}

	updateStatusBar(text: string, count: string = "") {
		if (this.statusBarItem) {
			this.statusBarItem.setText(count ? `${text} | ${count}` : text);
		}
	}

	// --- OLLAMA API ---

	async generateEmbedding(file: TFile) {
		const rawContent = await this.app.vault.read(file);

		// 1. Remove YAML Frontmatter
		// Regex: Start of line, ---, anything in between, end ---, and any following whitespace
		const contentWithoutFrontmatter = rawContent.replace(/^---\n[\s\S]*?\n---\s*/, '');
		
		// 2. Clean content (remove links/images)
		const cleanContent = contentWithoutFrontmatter
			.replace(/!\[\[.*?\]\]/g, '') 
			.replace(/\[\[([^\]]+)\]\]/g, (match, content) => {
				const parts = content.split('|');
				return parts[parts.length - 1]; // Returns the last part (Alias or Name)
			})
			.trim(); 

		// 3. CHECK: Is there anything left?
		if (cleanContent.length === 0) {
			// Save as "Skipped" so we don't re-process it next reboot
			this.vectorData[file.path] = {
				vector: [],
				mtime: file.stat.mtime,
				skipped: true
			};
			await this.saveData(this.vectorData);
			// console.log(`Skipped empty/metadata-only note: ${file.basename}`);
			return;
		}

		// 4. Truncate and Send
		const finalPrompt = cleanContent.substring(0, 8000);

		try {
			const response = await requestUrl({
				url: OLLAMA_URL,
				method: 'POST',
				body: JSON.stringify({
					model: OLLAMA_MODEL,
					prompt: finalPrompt
				})
			});

			const embedding = response.json.embedding;
			
			this.vectorData[file.path] = {
				vector: embedding,
				mtime: file.stat.mtime,
				skipped: false
			};
			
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

// --- SIDEBAR VIEW ---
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

		// Logic for displaying status in view
		const activeData = this.plugin.vectorData[activeFile.path];
		
		if (!activeData) {
			if (activeFile.path.startsWith(TARGET_FOLDER)) {
				container.createEl('p', { text: 'Processing...' });
			} else {
				container.createEl('p', { text: 'Note outside "Notes" folder.' });
			}
			return;
		}

		if (activeData.skipped) {
			container.createEl('p', { text: 'No content to connect (Metadata only).' });
			return;
		}

		// Calculate Scores
		const scores: { path: string; score: number }[] = [];
		const activeVector = activeData.vector;

		for (const [path, data] of Object.entries(this.plugin.vectorData)) {
			if (path === activeFile.path) continue; 
			if (data.skipped || !data.vector || data.vector.length === 0) continue; // Skip empty files in search

			const score = this.cosineSimilarity(activeVector, data.vector);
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
