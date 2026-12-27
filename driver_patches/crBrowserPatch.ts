import { type Project, SyntaxKind } from "ts-morph";
import { assertDefined } from "./utils.ts";

// ----------------------------
// server/chromium/crBrowser.ts
// ----------------------------
export function patchCRBrowser(project: Project) {
	// Add source file to the project
	const crBrowserSourceFile = project.addSourceFileAtPath("packages/playwright-core/src/server/chromium/crBrowser.ts");

	const crBrowserClass = crBrowserSourceFile.getClassOrThrow("CRBrowser");
	const attachMethod = crBrowserClass.getMethodOrThrow("_onAttachedToTarget");
	const crPageDecl = assertDefined(
		attachMethod.getDescendantsOfKind(SyntaxKind.VariableDeclaration).find(d => d.getName() === "crPage"),
		"crPage declaration in _onAttachedToTarget",
	);
	const crPageStatement = crPageDecl.getVariableStatementOrThrow();
	(crPageStatement.getParentOrThrow() as any).insertStatements(crPageStatement.getChildIndex() + 1, "crPage._initialTargetUrl = targetInfo.url;");

	// ------- CRDevTools Class -------
	const crBrowserContextClass = crBrowserSourceFile.getClassOrThrow("CRBrowserContext");

	// -- doRemoveInitScripts Method --
	const doRemoveInitScriptsMethod = crBrowserContextClass.getMethodOrThrow("doRemoveInitScripts");
	doRemoveInitScriptsMethod.setBodyText(`
		for (const page of this.pages())
			await (page.delegate as CRPage).removeInitScripts(initScripts);
	`);

	// -- doExposeBinding Method --
	crBrowserContextClass.addMethod({
		name: "doExposeBinding",
		isAsync: true,
		parameters: [{ name: "binding", type: "PageBinding" }],
	});
	const doExposeBindingMethod = crBrowserContextClass.getMethodOrThrow("doExposeBinding");
	doExposeBindingMethod.setBodyText(`
		for (const page of this.pages())
			await (page.delegate as CRPage).exposeBinding(binding);
	`);

	// -- doRemoveExposedBindings Method --
	crBrowserContextClass.addMethod({
		name: "doRemoveExposedBindings",
		isAsync: true,
	});
	const doRemoveExposedBindingsMethod = crBrowserContextClass.getMethodOrThrow("doRemoveExposedBindings");
	doRemoveExposedBindingsMethod.setBodyText(`
		for (const page of this.pages())
			await (page.delegate as CRPage).removeExposedBindings();
	`);
}
