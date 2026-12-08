import ProcessDetail from '@/components/process/ProcessDetail';
import ScreenshotViewer from '@/components/ScreenshotViewer';

export default async function VideoProcessPage({ params }) {
  const { id } = await params;
  return <>
    <ProcessDetail videoId={id} />
    <ScreenshotViewer />
  </>;
}
