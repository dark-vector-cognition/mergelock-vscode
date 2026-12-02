declare type Thenable<T> = PromiseLike<T>;

declare module "vscode" {
  export interface Disposable { dispose(): unknown; }
  export interface Event<T> { (listener: (e: T) => unknown, thisArgs?: unknown, disposables?: Disposable[]): Disposable; }
  export class Uri {
    readonly scheme: string; readonly authority: string; readonly path: string; readonly query: string; readonly fragment: string; readonly fsPath: string;
    static file(path: string): Uri; static parse(value: string, strict?: boolean): Uri; static joinPath(base: Uri, ...pathSegments: string[]): Uri; toString(skipEncoding?: boolean): string;
  }
  export class Position { readonly line: number; readonly character: number; constructor(line: number, character: number); }
  export class Range { readonly start: Position; readonly end: Position; constructor(start: Position, end: Position); constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number); }
  export enum DiagnosticSeverity { Error = 0, Warning = 1, Information = 2, Hint = 3 }
  export class Diagnostic { range: Range; message: string; severity: DiagnosticSeverity; source?: string; code?: string | number | { value: string | number; target: Uri }; constructor(range: Range, message: string, severity?: DiagnosticSeverity); }
  export interface DiagnosticCollection extends Disposable { readonly name: string; set(uri: Uri, diagnostics: readonly Diagnostic[] | undefined): void; delete(uri: Uri): void; clear(): void; }
  export enum StatusBarAlignment { Left = 1, Right = 2 }
  export class ThemeColor { readonly id: string; constructor(id: string); }
  export interface StatusBarItem extends Disposable { alignment: StatusBarAlignment; priority?: number; text: string; tooltip?: string; color?: string | ThemeColor; backgroundColor?: ThemeColor; command?: string; name?: string; accessibilityInformation?: { label: string; role?: string }; show(): void; hide(): void; }
  export interface SecretStorageChangeEvent { readonly key: string; }
  export interface SecretStorage { get(key: string): Thenable<string | undefined>; store(key: string, value: string): Thenable<void>; delete(key: string): Thenable<void>; readonly onDidChange: Event<SecretStorageChangeEvent>; }
  export interface Memento { keys(): readonly string[]; get<T>(key: string): T | undefined; get<T>(key: string, defaultValue: T): T; update(key: string, value: unknown): Thenable<void>; }
  export interface ExtensionContext { readonly subscriptions: Disposable[]; readonly workspaceState: Memento; readonly globalState: Memento; readonly secrets: SecretStorage; readonly extensionUri: Uri; readonly extensionPath: string; }
  export interface WorkspaceFolder { readonly uri: Uri; readonly name: string; readonly index: number; }
  export interface WorkspaceFoldersChangeEvent { readonly added: readonly WorkspaceFolder[]; readonly removed: readonly WorkspaceFolder[]; }
  export interface TextDocument { readonly uri: Uri; readonly fileName: string; readonly isUntitled: boolean; readonly languageId: string; readonly isDirty: boolean; }
  export interface ConfigurationChangeEvent { affectsConfiguration(section: string, scope?: Uri | WorkspaceFolder): boolean; }
  export interface WorkspaceConfiguration {
    get<T>(section: string): T | undefined; get<T>(section: string, defaultValue: T): T; has(section: string): boolean;
    inspect<T>(section: string): { key: string; defaultValue?: T; globalValue?: T; workspaceValue?: T; workspaceFolderValue?: T } | undefined;
  }
  export enum ViewColumn { Active = -1, Beside = -2, One = 1, Two = 2, Three = 3 }
  export interface WebviewOptions { readonly enableScripts?: boolean; readonly enableCommandUris?: boolean | readonly string[]; readonly localResourceRoots?: readonly Uri[]; }
  export interface Webview { options: WebviewOptions; html: string; readonly cspSource: string; }
  export interface WebviewPanel extends Disposable { readonly viewType: string; title: string; readonly webview: Webview; readonly visible: boolean; readonly active: boolean; reveal(viewColumn?: ViewColumn, preserveFocus?: boolean): void; readonly onDidDispose: Event<void>; }
  export interface QuickPickItem { label: string; description?: string; detail?: string; picked?: boolean; alwaysShow?: boolean; }
  export interface QuickPickOptions { title?: string; placeHolder?: string; ignoreFocusOut?: boolean; matchOnDescription?: boolean; matchOnDetail?: boolean; }
  export interface InputBoxOptions { title?: string; value?: string; prompt?: string; placeHolder?: string; password?: boolean; ignoreFocusOut?: boolean; validateInput?(value: string): string | undefined | null | Thenable<string | undefined | null>; }
  export interface OutputChannel extends Disposable { readonly name: string; append(value: string): void; appendLine(value: string): void; clear(): void; show(preserveFocus?: boolean): void; }
  export enum ProgressLocation { SourceControl = 1, Window = 10, Notification = 15 }
  export interface FileSystemWatcher extends Disposable { readonly onDidCreate: Event<Uri>; readonly onDidChange: Event<Uri>; readonly onDidDelete: Event<Uri>; }
  export namespace workspace {
    export const workspaceFolders: readonly WorkspaceFolder[] | undefined;
    export function getWorkspaceFolder(uri: Uri): WorkspaceFolder | undefined;
    export function getConfiguration(section?: string, scope?: Uri | WorkspaceFolder | null): WorkspaceConfiguration;
    export const onDidSaveTextDocument: Event<TextDocument>;
    export const onDidChangeTextDocument: Event<{ readonly document: TextDocument; readonly contentChanges: readonly unknown[] }> | undefined;
    export const onDidCreateFiles: Event<{ readonly files: readonly Uri[] }> | undefined;
    export const onDidDeleteFiles: Event<{ readonly files: readonly Uri[] }> | undefined;
    export const onDidRenameFiles: Event<{ readonly files: readonly { readonly oldUri: Uri; readonly newUri: Uri }[] }> | undefined;
    export function createFileSystemWatcher(globPattern: string): FileSystemWatcher;
    export const onDidChangeConfiguration: Event<ConfigurationChangeEvent>;
    export const onDidChangeWorkspaceFolders: Event<WorkspaceFoldersChangeEvent>;
  }
  export namespace window {
    export const activeTextEditor: { readonly document: TextDocument } | undefined;
    export const onDidChangeActiveTextEditor: Event<{ readonly document: TextDocument } | undefined> | undefined;
    export function createStatusBarItem(alignment?: StatusBarAlignment, priority?: number): StatusBarItem;
    export function createOutputChannel(name: string): OutputChannel;
    export function createWebviewPanel(viewType: string, title: string, showOptions: ViewColumn | { readonly viewColumn: ViewColumn; readonly preserveFocus?: boolean }, options?: WebviewOptions & { readonly retainContextWhenHidden?: boolean }): WebviewPanel;
    export function showInformationMessage<T extends string>(message: string, ...items: T[]): Thenable<T | undefined>;
    export function showWarningMessage<T extends string>(message: string, ...items: T[]): Thenable<T | undefined>;
    export function showErrorMessage<T extends string>(message: string, ...items: T[]): Thenable<T | undefined>;
    export function showQuickPick<T extends QuickPickItem>(items: readonly T[], options?: QuickPickOptions): Thenable<T | undefined>;
    export function showInputBox(options?: InputBoxOptions): Thenable<string | undefined>;
  }
  export namespace languages { export function createDiagnosticCollection(name?: string): DiagnosticCollection; }
  export namespace commands { export function registerCommand(command: string, callback: (...args: unknown[]) => unknown): Disposable; export function executeCommand<T = unknown>(command: string, ...rest: unknown[]): Thenable<T>; }
  export namespace env { export const appName: string; export function openExternal(target: Uri): Thenable<boolean>; }
}
