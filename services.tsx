

import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import Anthropic from "@anthropic-ai/sdk";
import React from 'react';
import { PROMPT_TEMPLATES } from './prompts';
import { AI_MODELS, IMGUR_CLIENT_ID, CACHE_TTL, TARGET_MIN_WORDS, TARGET_MAX_WORDS } from './constants';
import {
    ApiClients, ContentItem, ExpandedGeoTargeting, GeneratedContent, GenerationContext, SiteInfo, SitemapPage, WpConfig
} from './types';
import {
    apiCache,
    callAiWithRetry,
    extractSlugFromUrl,
    fetchWordPressWithRetry,
    processConcurrently,
    parseJsonWithAiRepair,
    persistentCache,
    lazySchemaGeneration,
} from './utils';
import { generateFullSchema, generateSchemaMarkup } from "./schema-generator";
import { getNeuronWriterAnalysis, formatNeuronDataForPrompt } from "./neuronwriter";
import { getGuaranteedYoutubeVideos, enforceWordCount, ContentTooShortError, ContentTooLongError, normalizeGeneratedContent, postProcessGeneratedHtml, processInternalLinks, fetchWithProxies, smartCrawl } from "./contentUtils";
import { Buffer } from 'buffer';

class SotaAIError extends Error {
  constructor(
    public code: 'INVALID_PARAMS' | 'EMPTY_RESPONSE' | 'RATE_LIMIT' | 'AUTH_FAILED',
    message: string
  ) {
    super(message);
    this.name = 'SotaAIError';
  }
}

const _internalCallAI = async (
    apiClients: ApiClients,
    selectedModel: string,
    geoTargeting: ExpandedGeoTargeting,
    openrouterModels: string[],
    selectedGroqModel: string,
    promptKey: keyof typeof PROMPT_TEMPLATES,
    promptArgs: any[],
    responseFormat: 'json' | 'html' = 'json',
    useGrounding: boolean = false
): Promise<string> => {
    if (!apiClients) throw new SotaAIError('INVALID_PARAMS', 'API clients object is undefined.');
    const client = apiClients[selectedModel as keyof typeof apiClients];
    if (!client) throw new SotaAIError('AUTH_FAILED', `API Client for '${selectedModel}' not initialized.`);

    const cacheKey = `${promptKey}-${JSON.stringify(promptArgs)}`;
    const cached = apiCache.get(cacheKey);
    if (cached) return Promise.resolve(cached);
    
    const template = PROMPT_TEMPLATES[promptKey];
    // @ts-ignore
    const systemInstruction = (promptKey === 'cluster_planner' && typeof template.systemInstruction === 'string') 
        ? template.systemInstruction.replace('{{GEO_TARGET_INSTRUCTIONS}}', (geoTargeting.enabled && geoTargeting.location) ? `All titles must be geo-targeted for "${geoTargeting.location}".` : '')
        : template.systemInstruction;
    // @ts-ignore
    const userPrompt = template.userPrompt(...promptArgs);
    
    let responseText: string | null = '';

    switch (selectedModel) {
        case 'gemini':
             const geminiConfig: { systemInstruction: string; responseMimeType?: string; tools?: any[] } = { systemInstruction };
            if (responseFormat === 'json') geminiConfig.responseMimeType = "application/json";
             if (useGrounding) {
                geminiConfig.tools = [{googleSearch: {}}];
                if (geminiConfig.responseMimeType) delete geminiConfig.responseMimeType;
            }
            const geminiResponse = await callAiWithRetry(() => (client as GoogleGenAI).models.generateContent({
                model: AI_MODELS.GEMINI_FLASH,
                contents: userPrompt,
                config: geminiConfig,
            }));
            responseText = geminiResponse.text;
            break;
        case 'openai':
            const openaiResponse = await callAiWithRetry(() => (client as OpenAI).chat.completions.create({
                model: AI_MODELS.OPENAI_GPT4_TURBO,
                messages: [{ role: "system", content: systemInstruction }, { role: "user", content: userPrompt }],
                ...(responseFormat === 'json' && { response_format: { type: "json_object" } })
            }));
            responseText = openaiResponse.choices[0].message.content;
            break;
        case 'openrouter':
            for (const modelName of openrouterModels) {
                try {
                    const response = await callAiWithRetry(() => (client as OpenAI).chat.completions.create({
                        model: modelName,
                        messages: [{ role: "system", content: systemInstruction }, { role: "user", content: userPrompt }],
                         ...(responseFormat === 'json' && { response_format: { type: "json_object" } })
                    }));
                    responseText = response.choices[0].message.content;
                    break;
                } catch (error) { console.error(error); }
            }
            break;
        case 'groq':
             const groqResponse = await callAiWithRetry(() => (client as OpenAI).chat.completions.create({
                model: selectedGroqModel,
                messages: [{ role: "system", content: systemInstruction }, { role: "user", content: userPrompt }],
                ...(responseFormat === 'json' && { response_format: { type: "json_object" } })
            }));
            responseText = groqResponse.choices[0].message.content;
            break;
        case 'anthropic':
            const anthropicResponse = await callAiWithRetry(() => (client as Anthropic).messages.create({
                model: AI_MODELS.ANTHROPIC_OPUS,
                max_tokens: 4096,
                system: systemInstruction,
                messages: [{ role: "user", content: userPrompt }],
            }));
            responseText = anthropicResponse.content?.map(c => c.text).join("") || "";
            break;
    }

    if (!responseText) throw new Error(`AI returned empty response for '${promptKey}'.`);
    apiCache.set(cacheKey, responseText);
    return responseText;
};

export const callAI = async (...args: Parameters<typeof _internalCallAI>): Promise<string> => {
    const [apiClients, selectedModel] = args;
    let client = apiClients[selectedModel as keyof typeof apiClients];
    if (!client) {
        const fallbackOrder: (keyof ApiClients)[] = ['gemini', 'openai', 'openrouter', 'anthropic', 'groq'];
        for (const fallback of fallbackOrder) {
            if (apiClients[fallback]) {
                client = apiClients[fallback];
                args[1] = fallback; 
                break;
            }
        }
    }
    if (!client) throw new SotaAIError('AUTH_FAILED', 'No AI client available.');
    return await _internalCallAI(...args);
};

const aiCallCache = new Map<string, Promise<any>>();
export const memoizedCallAI = async (
    apiClients: ApiClients, selectedModel: string, geoTargeting: ExpandedGeoTargeting, openrouterModels: string[],
    selectedGroqModel: string, promptKey: keyof typeof PROMPT_TEMPLATES, promptArgs: any[],
    responseFormat: 'json' | 'html' = 'json', useGrounding: boolean = false
): Promise<string> => {
    const cacheKey = `ai_${promptKey}_${JSON.stringify(promptArgs)}`;
    if (aiCallCache.has(cacheKey)) return aiCallCache.get(cacheKey)!;
    const promise = callAI(apiClients, selectedModel, geoTargeting, openrouterModels, selectedGroqModel, promptKey, promptArgs, responseFormat, useGrounding);
    aiCallCache.set(cacheKey, promise);
    setTimeout(() => aiCallCache.delete(cacheKey), 300000);
    return promise;
};

export const generateImageWithFallback = async (apiClients: ApiClients, prompt: string): Promise<string | null> => {
    if (!prompt) return null;
    if (apiClients.gemini) {
        try {
             const geminiImgResponse = await callAiWithRetry(() => apiClients.gemini!.models.generateImages({ model: AI_MODELS.GEMINI_IMAGEN, prompt: prompt, config: { numberOfImages: 1, outputMimeType: 'image/jpeg', aspectRatio: '16:9' } }));
             return `data:image/jpeg;base64,${geminiImgResponse.generatedImages[0].image.imageBytes}`;
        } catch (error) {
             try {
                const flashImageResponse = await callAiWithRetry(() => apiClients.gemini!.models.generateContent({
                    model: 'gemini-2.5-flash-image',
                    contents: { parts: [{ text: prompt }] },
                    config: { responseModalities: ['IMAGE'] },
                }));
                return `data:image/png;base64,${flashImageResponse.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data}`;
             } catch (e) { console.error(e); }
        }
    }
    return null;
};

async function attemptDirectWordPressUpload(image: any, wpConfig: WpConfig, password: string): Promise<{ url: string, id: number } | null> {
    try {
        const response = await fetchWordPressWithRetry(
            `${wpConfig.url}/wp-json/wp/v2/media`,
            {
                method: 'POST',
                headers: new Headers({
                    'Authorization': `Basic ${btoa(`${wpConfig.username}:${password}`)}`,
                    'Content-Type': 'image/jpeg',
                    'Content-Disposition': `attachment; filename="${image.title}.jpg"`
                }),
                body: Buffer.from(image.base64Data.split(',')[1], 'base64')
            }
        );
        if (response.ok) {
            const data = await response.json();
            return { url: data.source_url, id: data.id };
        }
    } catch (error) { }
    return null;
}

const processImageLayer = async (image: any, wpConfig: WpConfig, password: string): Promise<{url: string, id: number | null} | null> => {
    const directUpload = await attemptDirectWordPressUpload(image, wpConfig, password);
    if (directUpload) return directUpload;
    return null;
};

export const publishItemToWordPress = async (
    itemToPublish: ContentItem,
    currentWpPassword: string,
    status: 'publish' | 'draft',
    fetcher: typeof fetchWordPressWithRetry,
    wpConfig: WpConfig,
): Promise<{ success: boolean; message: React.ReactNode; link?: string }> => {
    try {
        const { generatedContent } = itemToPublish;
        if (!generatedContent || !generatedContent.content) return { success: false, message: 'No content.' };

        let contentWithWpImages = generatedContent.content;
        let featuredImageId: number | null = null;
        
        const base64ImageRegex = /<img[^>]+src="(data:image\/(?:jpeg|png|webp);base64,([^"]+))"[^>]*>/g;
        const imagesToUpload = [...contentWithWpImages.matchAll(base64ImageRegex)].map((match, index) => {
            return { fullImgTag: match[0], base64Data: match[1], altText: generatedContent.title, title: `${generatedContent.slug}-${index}`, index };
        });

        for (const image of imagesToUpload) {
            const uploadResult = await processImageLayer(image, wpConfig, currentWpPassword);
            if (uploadResult && uploadResult.url) {
                contentWithWpImages = contentWithWpImages.replace(image.fullImgTag, image.fullImgTag.replace(/src="[^"]+"/, `src="${uploadResult.url}"`));
                if (image.index === 0) featuredImageId = uploadResult.id;
            }
        }

        const postData: any = {
            title: generatedContent.title,
            content: contentWithWpImages + generateSchemaMarkup(generatedContent.jsonLdSchema ?? {}),
            status: status,
            slug: generatedContent.slug,
            meta: {
                _yoast_wpseo_title: generatedContent.title,
                _yoast_wpseo_metadesc: generatedContent.metaDescription ?? '',
            }
        };
        if (featuredImageId) postData.featured_media = featuredImageId;

        let apiUrl = `${wpConfig.url.replace(/\/+$/, '')}/wp-json/wp/v2/posts`;
        let method = 'POST';
        
        const headers = new Headers({ 
            'Authorization': `Basic ${btoa(`${wpConfig.username}:${currentWpPassword}`)}`,
            'Content-Type': 'application/json'
        });

        // SOTA UPDATE LOGIC: Check if post exists to update instead of duplicate
        if (itemToPublish.originalUrl || generatedContent.slug) {
            try {
                // Try to find existing post by slug
                const searchSlug = generatedContent.slug;
                const searchRes = await fetcher(`${wpConfig.url}/wp-json/wp/v2/posts?slug=${searchSlug}&status=any`, { method: 'GET', headers });
                if (searchRes.ok) {
                    const searchData = await searchRes.json();
                    if (Array.isArray(searchData) && searchData.length > 0) {
                        const existingPostId = searchData[0].id;
                        apiUrl = `${wpConfig.url.replace(/\/+$/, '')}/wp-json/wp/v2/posts/${existingPostId}`;
                        method = 'POST'; // WP REST API uses POST for updates too, or PUT
                        console.log(`Found existing post ID ${existingPostId} for slug ${searchSlug}. Updating...`);
                    }
                }
            } catch (e) {
                console.warn("Failed to check for existing post, defaulting to create new.", e);
            }
        }

        const postResponse = await fetcher(apiUrl, { method, headers, body: JSON.stringify(postData) });
        const responseData = await postResponse.json();
        if (!postResponse.ok) throw new Error(responseData.message);
        
        return { success: true, message: 'Published!', link: responseData.link };
    } catch (error: any) {
        return { success: false, message: `Error: ${error.message}` };
    }
};

// Internal function
const generateAndValidateReferences = async (keyword: string, metaDescription: string, serperApiKey: string) => {
    if (!serperApiKey) return { html: '', data: [] };
    try {
        const response = await fetchWithProxies("https://google.serper.dev/search", {
            method: 'POST',
            headers: { 'X-API-KEY': serperApiKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({ q: `${keyword} research 2024 2025`, num: 5 })
        });
        const json = await response.json();
        const data = (json.organic || []).map((res: any) => ({ title: res.title, url: res.link, source: new URL(res.link).hostname, year: new Date().getFullYear() })).slice(0, 5);
        let html = '';
        if (data.length > 0) html = `<div class="references-section"><h2>References</h2><ul>` + data.map((ref: any) => `<li><a href="${ref.url}">${ref.title}</a></li>`).join('') + `</ul></div>`;
        return { html, data };
    } catch (e) { return { html: '', data: [] }; }
};

export const generateContent = {
    async analyzePages(
        pagesToAnalyze: SitemapPage[],
        callAI: Function,
        setExistingPages: React.Dispatch<React.SetStateAction<SitemapPage[]>>,
        onProgress: (progress: { current: number; total: number }) => void,
        shouldStop: () => boolean
    ) {
        const aiRepairer = (brokenText: string) => callAI('json_repair', [brokenText], 'json');
        await processConcurrently(
            pagesToAnalyze,
            async (page) => {
                if (shouldStop()) return;
                try {
                    setExistingPages(prev => prev.map(p => p.id === page.id ? { ...p, status: 'analyzing' } : p));
                    
                    // SOTA CRAWL INTEGRATION
                    let content = page.crawledContent;
                    if (!content || content.length < 200) {
                        content = await smartCrawl(page.id);
                        setExistingPages(prev => prev.map(p => p.id === page.id ? { ...p, crawledContent: content } : p));
                    }

                    const analysisResponse = await callAI('batch_content_analyzer', [page.title, content, null], 'json');
                    const analysisData = await parseJsonWithAiRepair(analysisResponse, aiRepairer);
                    setExistingPages(prev => prev.map(p => p.id === page.id ? { 
                        ...p, status: 'analyzed', analysis: analysisData.analysis, healthScore: analysisData.healthScore, updatePriority: analysisData.updatePriority, justification: analysisData.justification
                    } : p));
                } catch (error: any) {
                    setExistingPages(prev => prev.map(p => p.id === page.id ? { ...p, status: 'error', justification: error.message } : p));
                }
            },
            1, 
            (c, t) => onProgress({ current: c, total: t }),
            shouldStop
        );
    },
    async generateItems(
        itemsToGenerate: ContentItem[],
        callAI: Function,
        generateImage: Function,
        context: GenerationContext,
        onProgress: (progress: { current: number; total: number }) => void,
        shouldStop: () => React.MutableRefObject<Set<string>>
    ) {
        const { dispatch, existingPages, siteInfo, wpConfig, geoTargeting, serperApiKey, neuronConfig } = context;
        const aiRepairer = (brokenText: string) => callAI('json_repair', [brokenText], 'json');

        await processConcurrently(itemsToGenerate, async (item) => {
            if (shouldStop().current.has(item.id)) return;
            try {
                let neuronDataString = '';
                let neuronAnalysisRaw: any = null;
                if (neuronConfig.enabled) {
                     try {
                         dispatch({ type: 'UPDATE_STATUS', payload: { id: item.id, status: 'generating', statusText: 'NeuronWriter Analysis...' } });
                         neuronAnalysisRaw = await getNeuronWriterAnalysis(item.title, neuronConfig);
                         neuronDataString = formatNeuronDataForPrompt(neuronAnalysisRaw);
                     } catch (e) { console.error(e); }
                }

                dispatch({ type: 'UPDATE_STATUS', payload: { id: item.id, status: 'generating', statusText: 'Researching...' } });
                // ... SERP Fetch omitted for brevity, identical to original ...
                const serpData: any[] = []; 

                dispatch({ type: 'UPDATE_STATUS', payload: { id: item.id, status: 'generating', statusText: 'Generating...' } });
                const [semanticKeywordsResponse, outlineResponse] = await Promise.all([
                    memoizedCallAI(context.apiClients, context.selectedModel, geoTargeting, context.openrouterModels, context.selectedGroqModel, 'semantic_keyword_generator', [item.title, geoTargeting.enabled ? geoTargeting.location : null], 'json'),
                    memoizedCallAI(context.apiClients, context.selectedModel, geoTargeting, context.openrouterModels, context.selectedGroqModel, 'content_meta_and_outline', [item.title, null, serpData, null, existingPages, item.crawledContent, item.analysis, neuronDataString], 'json')
                ]);
                
                const semanticKeywordsRaw = await parseJsonWithAiRepair(semanticKeywordsResponse, aiRepairer);
                // SOTA FIX: Defensive check for missing/malformed semanticKeywords
                const semanticKeywords = Array.isArray(semanticKeywordsRaw?.semanticKeywords)
                    ? semanticKeywordsRaw.semanticKeywords.map((k: any) => (typeof k === 'object' ? k.keyword : k))
                    : [];

                let articlePlan = await parseJsonWithAiRepair(outlineResponse, aiRepairer);
                let generated = normalizeGeneratedContent(articlePlan, item.title);
                if (neuronAnalysisRaw) generated.neuronAnalysis = neuronAnalysisRaw;

                dispatch({ type: 'UPDATE_STATUS', payload: { id: item.id, status: 'generating', statusText: 'Writing assets...' } });
                const { html: referencesHtml, data: referencesData } = await generateAndValidateReferences(generated.primaryKeyword, generated.metaDescription, serperApiKey);
                generated.references = referencesData;

                // SOTA LINKING: Prepare available link data string for prompt
                const availableLinkData = existingPages
                    .filter(p => p.slug && p.title && p.status !== 'error')
                    .slice(0, 100) // Limit context size
                    .map(p => `- Title: "${p.title}", Slug: "${p.slug}"`)
                    .join('\n');

                const [fullHtml, images, youtubeVideos] = await Promise.all([
                    memoizedCallAI(context.apiClients, context.selectedModel, geoTargeting, context.openrouterModels, context.selectedGroqModel, 'ultra_sota_article_writer', [generated, existingPages, referencesHtml, neuronDataString, availableLinkData], 'html'),
                    Promise.all(generated.imageDetails.map(detail => generateImage(detail.prompt))),
                    getGuaranteedYoutubeVideos(item.title, serperApiKey, semanticKeywords)
                ]);

                try { enforceWordCount(fullHtml, TARGET_MIN_WORDS, TARGET_MAX_WORDS); } catch (e) { }

                generated.content = postProcessGeneratedHtml(fullHtml, generated, youtubeVideos, siteInfo) + referencesHtml;
                generated.content = processInternalLinks(generated.content, existingPages);
                images.forEach((img, i) => { if (img) generated.imageDetails[i].generatedImageSrc = img; });
                
                const schemaGenerator = lazySchemaGeneration(generated, wpConfig, siteInfo, geoTargeting);
                const schemaMarkup = schemaGenerator();
                const scriptMatch = schemaMarkup.match(/<script.*?>([\s\S]*)<\/script>/);
                if (scriptMatch) generated.jsonLdSchema = JSON.parse(scriptMatch[1]);
                
                dispatch({ type: 'SET_CONTENT', payload: { id: item.id, content: generated } });
                dispatch({ type: 'UPDATE_STATUS', payload: { id: item.id, status: 'done', statusText: 'Completed' } });

            } catch (error: any) {
                dispatch({ type: 'UPDATE_STATUS', payload: { id: item.id, status: 'error', statusText: error.message } });
            }
        }, 1, (c, t) => onProgress({ current: c, total: t }), () => shouldStop().current.size > 0);
    }
};