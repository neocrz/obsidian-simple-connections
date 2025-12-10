import { Plugin, ItemView, WorkspaceLeaf, TFile, requestUrl, Notice, setIcon } from 'obsidian';

// --- CONFIGURATION ---
const VIEW_TYPE = 'local-connections-view';
// Ensure you have run: `ollama pull nomic-embed-text` in your terminal
const OLLAMA_MODEL = 'qwen3-embedding:0.6b'// 'nomic-embed-text';
const OLLAMA_URL = 'http://localhost:11434/api/embeddings';

// --- INTERFACES ---
interface VectorStore {
	[filePath: string]: number[];
}

export default class LocalConnectionsPlugin extends Plugin {
	vectorData: VectorStore = {};
	view: ConnectionsView | null = null;

	async onload() {
		// 1. Load saved vectors from disk
		this.vectorData = Object.assign({}, await this.loadData());

		// 2. Register the Sidebar View
		this.registerView(VIEW_TYPE, (leaf) => (this.view = new ConnectionsView(leaf, this)));

		// 3. Add Ribbon Icon to open the view
		this.addRibbonIcon('link', 'Open Local Connections', () => {
			this.activateView();
		});

		// 4. Listen: When a file is modified, update its embedding
		this.registerEvent(this.app.vault.on('modify', async (file) => {
			if (file instanceof TFile && file.extension === 'md') {
				await this.generateEmbedding(file);
				if (this.view) this.view.update();
			}
		}));

		// 5. Listen: When user switches notes, update the view
		this.registerEvent(this.app.workspace.on('active-leaf-change', () => {
			if (this.view) this.view.update();
		}));

		// 6. Command: Index the specific file you are looking at manually
		this.addCommand({
			id: 'index-current-file',
			name: 'Index Current File',
			callback: () => {
				const file = this.app.workspace.getActiveFile();
				if (file) {
					this.generateEmbedding(file).then(() => {
						new Notice(`Indexed: ${file.basename}`);
						if (this.view) this.view.update();
					});
				}
			}
		});

		// 7. Command: Index All Files (Bulk)
		this.addCommand({
			id: 'index-all-files',
			name: 'Index Entire Vault (Ollama)',
			callback: async () => {
				const files = this.app.vault.getMarkdownFiles();
				new Notice(`Starting indexing of ${files.length} files...`);
				
				for (const [index, file] of files.entries()) {
					// Optional: Skip if already indexed to save time
					// if (this.vectorData[file.path]) continue; 
					
					await this.generateEmbedding(file);
					
					// Update status every 10 files
					if (index % 10 === 0) {
						new Notice(`Indexed ${index}/${files.length}`);
					}
				}
				new Notice('Vault Indexing Complete!');
				if (this.view) this.view.update();
			}
		});
	}

	async onunload() {
		this.app.workspace.detachLeavesOfType(VIEW_TYPE);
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

	// --- CORE LOGIC: OLLAMA ---
	async generateEmbedding(file: TFile) {
		const content = await this.app.vault.read(file);
		
		// Clean content (remove markdown links images to save tokens)
		const cleanContent = content
			.replace(/!\[\[.*?\]\]/g, '') // Remove images
			.replace(/\[\[.*?\]\]/g, '')  // Remove internal links (optional, keeps semantic focus)
			.substring(0, 8000); // Truncate to avoid context limits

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
			
			// Save to memory
			this.vectorData[file.path] = embedding;
			// Save to disk
			await this.saveData(this.vectorData);
			
		} catch (error) {
			console.error("Ollama Connection Failed. Is Ollama running?", error);
			new Notice("Failed to connect to Ollama.");
		}
	}
}

// --- UI COMPONENT ---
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
		
		const header = container.createEl('h4', { text: 'Related Notes' });
		header.style.marginBottom = '10px';

		const activeFile = this.app.workspace.getActiveFile();
		if (!activeFile) {
			container.createEl('p', { text: 'No active file.' });
			return;
		}

		const activeVector = this.plugin.vectorData[activeFile.path];
		if (!activeVector) {
			const btn = container.createEl('button', { text: 'Index this note' });
			btn.onclick = () => this.plugin.generateEmbedding(activeFile).then(() => this.update());
			return;
		}

		// Calculate Scores
		const scores: { path: string; score: number }[] = [];
		for (const [path, vector] of Object.entries(this.plugin.vectorData)) {
			if (path === activeFile.path) continue; // Skip self
			const score = this.cosineSimilarity(activeVector, vector);
			if (score > 0.4) { // Minimum relevance threshold
				scores.push({ path, score });
			}
		}

		// Sort and Display Top 10
		scores.sort((a, b) => b.score - a.score);
		const topResults = scores.slice(0, 10);

		if (topResults.length === 0) {
			container.createEl('p', { text: 'No connections found yet.' });
			return;
		}

		const list = container.createEl('div', { cls: 'sc-list' });
		
		for (const item of topResults) {
			const file = this.app.vault.getAbstractFileByPath(item.path);
			if (!file) continue;

			const row = list.createEl('div', { cls: 'sc-item' });
			
			// Score Bar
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

	// --- MATH HELPER ---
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
