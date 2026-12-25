import { MetaBadge } from '@/components/common/meta-badge';
import { INTEGRATION_LOGOS } from '@/components/common/settings/integration-logos';
import { cn } from '@/lib/utils';
import { Cpu } from 'lucide-react';
import { useId, type ReactNode } from 'react';

type LogoProps = { className?: string };

function GrokLogo({ className }: LogoProps) {
   return (
      <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
         <path d="M12 1.25 13.85 9.1 21.75 12 13.85 14.9 12 22.75 10.15 14.9 2.25 12l7.9-2.9z" />
      </svg>
   );
}

function KiroLogo({ className }: LogoProps) {
   return (
      <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
         <path d="M5 3h5.2v8.1L17.8 3H24l-8.6 9.2L24 21h-6.3l-7.5-8.2V21H5z" />
      </svg>
   );
}

function KimiLogo({ className }: LogoProps) {
   return (
      <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
         <path d="M16.4 3.2a9.2 9.2 0 1 0 4.4 16.6 11 11 0 0 1-4.4-16.6Z" />
      </svg>
   );
}

function OpenAiLogo({ className }: LogoProps) {
   const id = `openai-${useId().replace(/:/g, '')}`;
   return (
      <svg viewBox="0 0 512 512" className={className} fill="currentColor" aria-hidden>
         <defs>
            <path
               id={id}
               d="m243.3 208.7 88.9 51.3c.3.1.5.4.5.7V361c5.8-.3 11.5-.7 17-.9a79.8 79.8 0 0053.3-38.7c17.6-30.3 13.6-68.5-9.9-94.5-6-5-12-10-17.8-14.8-.5-.3-1.3-.8-1.9-1.1l-61.8-35.7a10.4 10.4 0 00-10.5 0l-57.7 33.5zm105.1 43.7-77.8-44.9 26.9-15.5c.3-.2.6-.2.9-.1l64.4 37.2c28.7 16.6 38.5 53.3 21.9 81.9a59.9 59.9 0 01-31.2 26.3v-75.8c0-3.7-2-7.2-5.2-9.1z"
            />
         </defs>
         <use href={`#${id}`} />
         <use href={`#${id}`} transform="rotate(60 256 256)" />
         <use href={`#${id}`} transform="rotate(120 256 256)" />
         <use href={`#${id}`} transform="rotate(180 256 256)" />
         <use href={`#${id}`} transform="rotate(240 256 256)" />
         <use href={`#${id}`} transform="rotate(300 256 256)" />
      </svg>
   );
}

function GeminiLogo({ className }: LogoProps) {
   const id = `gemini-${useId().replace(/:/g, '')}`;
   return (
      <svg viewBox="0 0 24 24" className={className} aria-hidden>
         <defs>
            <linearGradient id={id} x1="0%" y1="100%" x2="100%" y2="0%">
               <stop offset="0%" stopColor="#1C7DFF" />
               <stop offset="50%" stopColor="#7B61FF" />
               <stop offset="100%" stopColor="#FF4E8A" />
            </linearGradient>
         </defs>
         <path
            fill={`url(#${id})`}
            d="M12 0c0 6.627 5.373 12 12 12-6.627 0-12 5.373-12 12 0-6.627-5.373-12-12-12C6.627 12 12 6.627 12 0Z"
         />
      </svg>
   );
}

function QoderLogo({ className }: LogoProps) {
   return (
      <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
         <path d="M12 2.5A9.5 9.5 0 1 0 18.7 19l2.1 2.1 1.4-1.4-2-2A9.5 9.5 0 0 0 12 2.5Zm0 2a7.5 7.5 0 1 1 0 15 7.5 7.5 0 0 1 0-15Z" />
      </svg>
   );
}

function MistralLogo({ className }: LogoProps) {
   return (
      <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
         <path d="M3 21V3h4.2l4.8 8.4L16.8 3H21v18h-4.2v-9.6l-4.8 8.4-4.8-8.4V21H3z" />
      </svg>
   );
}

function AwsLogo({ className }: LogoProps) {
   return (
      <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden>
         <path d="M6.763 10.036c0 .296.032.535.088.71.064.176.144.368.256.576.04.063.056.127.056.183 0 .08-.048.16-.152.24l-.503.335a.383.383 0 0 1-.208.072c-.08 0-.16-.04-.239-.112a2.47 2.47 0 0 1-.287-.375 6.18 6.18 0 0 1-.248-.471c-.622.734-1.405 1.101-2.347 1.101-.67 0-1.205-.191-1.596-.574-.391-.384-.59-.894-.59-1.533 0-.678.239-1.23.726-1.644.487-.415 1.133-.623 1.955-.623.272 0 .551.024.846.064.296.04.6.104.918.176v-.583c0-.607-.127-1.03-.375-1.277-.255-.248-.686-.367-1.3-.367-.28 0-.568.031-.863.103-.295.072-.583.16-.862.272a2.287 2.287 0 0 1-.28.104.488.488 0 0 1-.127.023c-.112 0-.168-.08-.168-.247v-.391c0-.128.016-.224.056-.28a.597.597 0 0 1 .224-.167c.279-.144.614-.264 1.005-.36a4.84 4.84 0 0 1 1.246-.151c.95 0 1.644.216 2.091.647.439.43.662 1.085.662 1.963v2.586zm-3.24 1.214c.263 0 .534-.048.822-.144.287-.096.543-.271.758-.51.128-.152.224-.32.272-.512.047-.191.08-.423.08-.694v-.335a6.66 6.66 0 0 0-.735-.136 6.02 6.02 0 0 0-.75-.048c-.535 0-.926.104-1.19.32-.263.215-.39.518-.39.917 0 .375.095.655.295.846.191.2.47.296.838.296zm6.41.862c-.144 0-.24-.024-.304-.08-.064-.048-.12-.16-.168-.311L7.586 5.55a1.398 1.398 0 0 1-.072-.32c0-.128.064-.2.191-.2h.783c.151 0 .255.025.31.08.065.048.113.16.16.312l1.342 5.284 1.245-5.284c.04-.16.088-.264.151-.312a.549.549 0 0 1 .32-.08h.638c.152 0 .256.025.32.08.063.048.12.16.151.312l1.261 5.348 1.381-5.348c.048-.16.104-.264.16-.312a.52.52 0 0 1 .311-.08h.743c.127 0 .2.065.2.2 0 .04-.009.08-.017.128a1.137 1.137 0 0 1-.056.2l-1.923 6.17c-.048.16-.104.263-.168.311a.51.51 0 0 1-.303.08h-.687c-.151 0-.255-.024-.32-.08-.063-.056-.119-.16-.15-.32l-1.238-5.148-1.23 5.14c-.04.16-.087.264-.15.32-.065.056-.177.08-.32.08zm10.256.215c-.415 0-.83-.048-1.229-.143-.399-.096-.71-.2-.918-.32-.128-.071-.215-.151-.247-.223a.563.563 0 0 1-.048-.224v-.407c0-.167.064-.247.183-.247.048 0 .096.008.144.024.048.016.12.048.2.08.271.12.566.215.878.279.319.064.63.096.95.096.502 0 .894-.088 1.165-.264a.86.86 0 0 0 .415-.758.777.777 0 0 0-.215-.559c-.144-.151-.416-.287-.807-.415l-1.157-.36c-.583-.183-1.014-.454-1.277-.813a1.902 1.902 0 0 1-.4-1.158c0-.335.073-.63.216-.886.144-.255.335-.479.575-.654.24-.184.51-.32.83-.415.32-.096.655-.136 1.006-.136.175 0 .359.008.535.032.183.024.35.056.518.088.16.04.312.08.455.127.144.048.256.096.336.144a.69.69 0 0 1 .24.2.43.43 0 0 1 .071.263v.375c0 .168-.064.256-.184.256a.83.83 0 0 1-.303-.096 3.652 3.652 0 0 0-1.532-.311c-.455 0-.815.071-1.062.223-.248.152-.375.383-.375.71 0 .224.08.416.24.567.159.152.454.304.877.44l1.134.358c.574.184.99.44 1.237.767.247.327.367.702.367 1.117 0 .343-.072.655-.207.926-.144.272-.336.511-.583.703-.248.2-.543.343-.886.447-.36.111-.734.167-1.142.167zM21.698 16.207c-2.626 1.94-6.442 2.969-9.722 2.969-4.598 0-8.74-1.7-11.87-4.526-.247-.223-.024-.527.272-.351 3.384 1.963 7.559 3.153 11.877 3.153 2.914 0 6.114-.607 9.06-1.852.439-.2.814.287.383.607zM22.792 14.961c-.336-.43-2.22-.207-3.074-.103-.255.032-.295-.192-.063-.36 1.5-1.053 3.967-.75 4.254-.399.287.36-.08 2.826-1.485 4.007-.215.184-.423.088-.327-.151.32-.79 1.03-2.57.695-2.994z" />
      </svg>
   );
}

const RUNTIME_LOGOS: Record<string, (props: LogoProps) => ReactNode> = {
   grok: GrokLogo,
   xai: GrokLogo,
   kiro: KiroLogo,
   kimi: KimiLogo,
   qoder: QoderLogo,
   mistral: MistralLogo,
   openai: OpenAiLogo,
   anthropic: INTEGRATION_LOGOS.claude,
   gemini: GeminiLogo,
   'gemini-cli': GeminiLogo,
   bedrock: AwsLogo,
};

function RuntimeMark({ runtimeId, className }: { runtimeId?: string | null; className?: string }) {
   const Logo = runtimeId ? (RUNTIME_LOGOS[runtimeId] ?? INTEGRATION_LOGOS[runtimeId]) : undefined;
   if (Logo) return <Logo className={className} />;
   return <Cpu className={className} aria-hidden />;
}

/**
 * A subscription runtime's mark, framed like Settings → Integrations, with an
 * optional label (the model or the product name).
 */
export function RuntimeProviderBadge({
   runtimeId,
   label,
   title,
   className,
   size = 'sm',
   bare = false,
   truncate = true,
}: {
   runtimeId?: string | null;
   label?: string;
   title?: string;
   className?: string;
   size?: 'sm' | 'md';
   /** Just the SVG, for a control that already has its own chrome. */
   bare?: boolean;
   truncate?: boolean;
}) {
   const framed = size === 'md';
   const mark = (
      <RuntimeMark runtimeId={runtimeId} className={framed ? 'size-[60%]' : 'size-3.5 shrink-0'} />
   );

   if (bare) {
      return (
         <span className={cn('inline-flex shrink-0', className)} title={title}>
            {mark}
         </span>
      );
   }

   if (!label) {
      return (
         <span
            className={cn(
               'inline-flex shrink-0 items-center justify-center rounded-md border bg-background',
               framed ? 'size-9' : 'size-5',
               className
            )}
            title={title}
            aria-hidden={title ? undefined : true}
         >
            {mark}
         </span>
      );
   }

   return (
      <MetaBadge icon={mark} title={title ?? label} className={className} truncate={truncate}>
         {label}
      </MetaBadge>
   );
}
